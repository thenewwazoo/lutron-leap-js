import debug from 'debug';
import * as util from 'util';
import { EventEmitter } from 'events';

import ipaddress = require('ip-address');
import dnspacket = require('dns-packet');
import { Protocol, MDNSServiceDiscovery, MDNSService } from 'tinkerhub-mdns';
import TypedEmitter from 'typed-emitter';

import { SmartBridge, LEAP_PORT } from './SmartBridge';

const logDebug = debug('leap:protocol:discovery');

const LINK_LOCAL_V4 = new ipaddress.Address4('169.254.0.0/16');
const LOOPBACK_V4 = new ipaddress.Address4('127.0.0.0/8');

type BridgeFinderEvents = {
    discovered: (bridgeInfo: BridgeNetInfo) => void;
    failed: (error: Error) => void;
};

type HostAndPort = {
    host: string;
    port: number;
};

export type BridgeNetInfo = {
    bridgeid: string;
    ipAddr: string;
    systype?: string;
};

export class BridgeFinder extends (EventEmitter as new () => TypedEmitter<BridgeFinderEvents>) {
    private discovery?: MDNSServiceDiscovery;
    // What was last reported for each mDNS service, so that an update which
    // leaves the bridge's address alone is not reported again.
    private reported = new Map<string, BridgeNetInfo>();

    constructor() {
        super();
    }

    public beginSearching() {
        this.discovery = new MDNSServiceDiscovery({
            type: 'lutron',
            protocol: Protocol.TCP,
        });
        this.discovery.onAvailable((svc: MDNSService) => this.handleAndEmit(svc, false));
        // An update carries the new service first and the previous one second.
        // A bridge that changes address (a new DHCP lease, or a lease regained
        // after falling back to link-local) only ever arrives this way: its
        // service id is unchanged, so it never becomes available again.
        this.discovery.onUpdate((svc: MDNSService) => this.handleAndEmit(svc, true));
    }

    private handleAndEmit(svc: MDNSService, isUpdate: boolean): void {
        this.handleDiscovery(svc)
            .then((bridgeInfo: BridgeNetInfo) => {
                if (isUpdate && isSameBridgeNetInfo(this.reported.get(svc.id), bridgeInfo)) {
                    logDebug('bridge', bridgeInfo.bridgeid, 'updated without changing address; ignoring');
                    return;
                }

                this.reported.set(svc.id, bridgeInfo);
                this.emit('discovered', bridgeInfo);
            })
            .catch((e) => {
                logDebug('failed to handle discovery:', e);
                this.emit('failed', e);
            });
    }

    private async handleDiscovery(svc: MDNSService): Promise<BridgeNetInfo> {
        const systype = svc.data.get('systype');
        if (typeof systype === 'boolean') {
            throw new Error(`got boolean systype with value ${systype}`);
        }

        const ipaddr = this.extractIp(svc.addresses);
        logDebug('got useful ipaddr', ipaddr);

        if (!ipaddr) {
            logDebug('thing without useful address:', svc);
            throw new Error('could not get a useful address');
        }

        const bridgeID = await this.getBridgeID(svc.id);
        logDebug('extracted bridge ID:', bridgeID);

        return {
            bridgeid: bridgeID,
            ipAddr: ipaddr,
            systype,
        };
    }

    public destroy(): void {
        if (this.discovery) {
            this.discovery.destroy();
        }
    }

    private extractIp(haps: HostAndPort[]): string | undefined {
        for (const hostandport of haps) {
            logDebug('checking', hostandport);

            // prefer the ipv6 address, but only if it's reachable
            //
            // FIXME: this code is untested in real life, as my home network is
            // ipv4 only.

            const _ip = hostandport.host;
            try {
                const addr = new ipaddress.Address6(_ip);
                if (!addr.isLinkLocal() && !addr.isLoopback()) {
                    // TODO is this sufficient?
                    return _ip;
                }
            } catch (e) {
                // try again, but as ipv4
                logDebug('was not ipv6:', e);
                try {
                    const addr = new ipaddress.Address4(_ip);
                    if (!addr.isInSubnet(LINK_LOCAL_V4) && !addr.isInSubnet(LOOPBACK_V4)) {
                        return _ip;
                    }
                    logDebug('skipping unusable ipv4 address', _ip);
                } catch (e) {
                    // okay, apparently it's some garbage. log it and move on
                    logDebug('could not parse HostAndPort', hostandport, 'because', e);
                }
            }
        }

        return undefined;
    }

    private async getBridgeID(mdnsID: string): Promise<string> {
        // @ts-ignore: reaching into the serviceData private member lets us
        // avoid having to repeat a query for the SRV record. there's no
        // "official" way to get to it, but we can rely on it implicitly
        // existing.
        const tgt: string = this.discovery!.serviceData.get(mdnsID).SRV._record.target;

        try {
            return tgt.match(/[Ll]utron-(?<id>\w+)\.local/)!.groups!.id.toUpperCase();
        } catch (e) {
            throw new Error(`could not get bridge serial number from ${tgt}: ${e}`);
        }
    }
}

function isSameBridgeNetInfo(a: BridgeNetInfo | undefined, b: BridgeNetInfo): boolean {
    return a !== undefined && a.bridgeid === b.bridgeid && a.ipAddr === b.ipAddr && a.systype === b.systype;
}
