import { describe, expect, it } from 'vitest';
import { resolveSelfHostedControlOrigin } from '@lody/platform';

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
