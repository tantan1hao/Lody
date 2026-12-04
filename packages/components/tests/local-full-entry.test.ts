import { describe, expect, it } from 'vitest';
import {
  SelfHostedReleaseFileSchema,
  createStaticLoroStreamsTokenProvider,
  resolveSelfHostedControlOrigin,
} from '@lody/platform';

describe('resolveSelfHostedControlOrigin loopback http', () => {
  it('allows http on 127.0.0.1 and still rejects other http origins', () => {
    expect(resolveSelfHostedControlOrigin('http://127.0.0.1')).toBe('http://127.0.0.1');
    expect(resolveSelfHostedControlOrigin('http://127.0.0.1:4173')).toBe(
      'http://127.0.0.1:4173'
    );
    expect(() => resolveSelfHostedControlOrigin('http://example.com')).toThrow(
      /URL must use HTTPS/
    );
  });

  it('allows http on localhost and ::1', () => {
    expect(resolveSelfHostedControlOrigin('http://localhost')).toBe('http://localhost');
    expect(resolveSelfHostedControlOrigin('http://[::1]')).toBe('http://[::1]');
    expect(resolveSelfHostedControlOrigin('http://[::1]:4173')).toBe('http://[::1]:4173');
  });
});

describe('streams and release file urls', () => {
  it('keeps a path-bearing Streams base URL unchanged', () => {
    const provider = createStaticLoroStreamsTokenProvider({
      baseUrl: 'https://example.test/proxy/streams',
      token: 'lody-oss',
    });
    expect(provider.getGatewayBaseUrl()).toBe('https://example.test/proxy/streams');
  });

  it('rejects a loopback HTTP release file URL', () => {
    expect(() =>
      SelfHostedReleaseFileSchema.parse({
        url: 'http://127.0.0.1/update.dmg',
        size: 1,
        sha512: `${'A'.repeat(86)}==`,
      })
    ).toThrow(/HTTPS/);
  });
});
