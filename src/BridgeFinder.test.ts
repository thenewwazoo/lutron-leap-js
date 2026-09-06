import { BridgeFinder, BridgeNetInfo } from './BridgeFinder';

type ServiceHandler = (svc: any, previous?: any) => void;

// Stands in for tinkerhub-mdns's MDNSServiceDiscovery so a test can hand the
// finder whatever service records it likes.
const mockDiscovery = {
    available: [] as ServiceHandler[],
    updated: [] as ServiceHandler[],
    serviceData: new Map<string, any>(),
    onAvailable(handler: ServiceHandler) {
        this.available.push(handler);
    },
    onUpdate(handler: ServiceHandler) {
        this.updated.push(handler);
    },
    destroy() {
        // nothing to tear down
    },
};

jest.mock('tinkerhub-mdns', () => ({
    Protocol: { TCP: 'tcp' },
    MDNSServiceDiscovery: jest.fn(() => mockDiscovery),
}));

const LEAP_PORT = 8081;

let finder: BridgeFinder;

// Builds the service object tinkerhub-mdns would hand us for a bridge
// advertising the given addresses, and plants the SRV record getBridgeID()
// reads back out of the discovery.
function service(id: string, hosts: string[], target = 'Lutron-0123abcd.local') {
    mockDiscovery.serviceData.set(id, { SRV: { _record: { target } } });
    return {
        id,
        addresses: hosts.map((host) => ({ host, port: LEAP_PORT })),
        data: new Map<string, string>([['systype', 'SmartBridge']]),
    };
}

function announce(svc: any) {
    mockDiscovery.available.forEach((handler) => handler(svc));
}

// tinkerhub-mdns passes the new service first and the one it replaced second.
function update(svc: any, previous: any) {
    mockDiscovery.updated.forEach((handler) => handler(svc, previous));
}

function nextDiscovered(): Promise<BridgeNetInfo> {
    return new Promise((resolve) => finder.once('discovered', resolve));
}

function nextFailed(): Promise<Error> {
    return new Promise((resolve) => finder.once('failed', resolve));
}

function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
    mockDiscovery.available = [];
    mockDiscovery.updated = [];
    mockDiscovery.serviceData.clear();
    finder = new BridgeFinder();
    finder.beginSearching();
});

afterEach(() => {
    finder.destroy();
});

describe('address selection', () => {
    it('reports a routable ipv4 address', async () => {
        const discovered = nextDiscovered();
        announce(service('one', ['192.0.2.10']));

        expect(await discovered).toEqual({ bridgeid: '0123ABCD', ipAddr: '192.0.2.10', systype: 'SmartBridge' });
    });

    it('skips a link-local ipv4 address in favour of a routable one', async () => {
        const discovered = nextDiscovered();
        announce(service('one', ['169.254.10.20', '192.0.2.10']));

        expect((await discovered).ipAddr).toEqual('192.0.2.10');
    });

    it('skips a link-local ipv4 address regardless of order', async () => {
        const discovered = nextDiscovered();
        announce(service('one', ['192.0.2.10', '169.254.10.20']));

        expect((await discovered).ipAddr).toEqual('192.0.2.10');
    });

    it('skips a loopback ipv4 address', async () => {
        const discovered = nextDiscovered();
        announce(service('one', ['127.0.0.1', '198.51.100.7']));

        expect((await discovered).ipAddr).toEqual('198.51.100.7');
    });

    it('skips a link-local ipv6 address', async () => {
        const discovered = nextDiscovered();
        announce(service('one', ['fe80::1', '192.0.2.10']));

        expect((await discovered).ipAddr).toEqual('192.0.2.10');
    });

    it('fails when only a link-local address is advertised', async () => {
        const onDiscovered = jest.fn();
        finder.on('discovered', onDiscovered);
        const failed = nextFailed();
        announce(service('one', ['169.254.10.20']));

        expect((await failed).message).toMatch(/could not get a useful address/);
        await settle();
        expect(onDiscovered).not.toHaveBeenCalled();
    });
});

describe('re-announcement', () => {
    it('reports a bridge again when its address changes', async () => {
        const first = nextDiscovered();
        const before = service('one', ['192.0.2.10']);
        announce(before);
        expect((await first).ipAddr).toEqual('192.0.2.10');

        const second = nextDiscovered();
        update(service('one', ['192.0.2.20']), before);
        expect((await second).ipAddr).toEqual('192.0.2.20');
    });

    it('reports a bridge that regains a routable address after advertising only a link-local one', async () => {
        const failed = nextFailed();
        const before = service('one', ['169.254.10.20']);
        announce(before);
        expect((await failed).message).toMatch(/could not get a useful address/);

        const discovered = nextDiscovered();
        update(service('one', ['169.254.10.20', '192.0.2.10']), before);
        expect((await discovered).ipAddr).toEqual('192.0.2.10');
    });

    it('does not report a bridge again when an update leaves its address alone', async () => {
        const first = nextDiscovered();
        const before = service('one', ['192.0.2.10']);
        announce(before);
        await first;

        const onDiscovered = jest.fn();
        finder.on('discovered', onDiscovered);
        update(service('one', ['169.254.10.20', '192.0.2.10']), before);
        update(service('one', ['192.0.2.10', 'fe80::1']), before);
        await settle();

        expect(onDiscovered).not.toHaveBeenCalled();
    });

    it('reports a bridge again when it becomes available at the same address', async () => {
        const first = nextDiscovered();
        announce(service('one', ['192.0.2.10']));
        await first;

        const second = nextDiscovered();
        announce(service('one', ['192.0.2.10']));
        expect((await second).ipAddr).toEqual('192.0.2.10');
    });

    it('keeps bridges apart', async () => {
        const first = nextDiscovered();
        announce(service('one', ['192.0.2.10'], 'Lutron-0123abcd.local'));
        await first;

        const second = nextDiscovered();
        announce(service('two', ['192.0.2.10'], 'Lutron-4567ef01.local'));
        expect((await second).bridgeid).toEqual('4567EF01');

        const onDiscovered = jest.fn();
        finder.on('discovered', onDiscovered);
        update(service('one', ['192.0.2.10']), null);
        await settle();
        expect(onDiscovered).not.toHaveBeenCalled();
    });
});
