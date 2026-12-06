import { BridgeFinder } from './BridgeFinder';

function extractIp(...hosts: string[]): string | undefined {
    // extractIp is private, and going through discovery would require real mDNS
    return (new BridgeFinder() as any).extractIp(hosts.map((host) => ({ host, port: 8081 })));
}

test.each(['192.168.1.10', '2001:db8::1', 'fd00::1', '::ffff:192.168.1.1'])('accepts %s', (host) => {
    expect(extractIp(host)).toEqual(host);
});

test.each(['fe80::1', 'fe80::1%en0', 'fe80:0:0:1::1', 'febf::1', '::1', '::ffff:127.0.0.1'])(
    'skips link-local or loopback IPv6 address %s',
    (host) => {
        expect(extractIp(host)).toBeUndefined();
    },
);

test.each(['010.0.0.1', '192.168.001.010', 'bridge.local', 'garbage', ''])('rejects %p', (host) => {
    expect(extractIp(host)).toBeUndefined();
});

test('returns the first usable address', () => {
    expect(extractIp('fe80::1', 'garbage', '192.168.1.10', '192.168.1.11')).toEqual('192.168.1.10');
});

test('returns undefined when there are no addresses', () => {
    expect(extractIp()).toBeUndefined();
});
