import { describe, expect, it } from 'vitest';
import { platformIssuer } from './oidc';

describe('platformIssuer', () => {
  it('derives auth.<domain> on platform.<domain>, keeping scheme and port', () => {
    expect(platformIssuer({ protocol: 'https:', hostname: 'platform.dms.example.com', port: '' })).toBe('https://auth.dms.example.com/realms/platform');
    expect(platformIssuer({ protocol: 'https:', hostname: 'platform.10-0-0-5.nip.io', port: '8443' })).toBe('https://auth.10-0-0-5.nip.io:8443/realms/platform');
  });
  it('keeps the dev default on localhost and honours the override', () => {
    expect(platformIssuer({ protocol: 'http:', hostname: 'platform.localhost', port: '8080' })).toBe('http://auth.localhost:8180/realms/platform');
    expect(platformIssuer({ protocol: 'http:', hostname: 'x', port: '' }, 'https://k/realms/p')).toBe('https://k/realms/p');
  });
});
