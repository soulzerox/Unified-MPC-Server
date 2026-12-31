import { describe, expect, it } from 'vitest';
import { isCredentialEnvironmentKey, sanitizedChildEnvironment } from './sanitized-child-environment.js';
import { sanitizedNativeHostEnvironment } from './native-host-protocol.js';

describe('sanitizedChildEnvironment', () => {
  it('removes credential-looking and ambient traceparent variables while preserving desktop session handles', () => {
    const result = sanitizedChildEnvironment({
      CONTROL_PLANE_API_KEY: 'secret',
      OPENAI_TOKEN: 'secret',
      DATABASE_PASSWORD: 'secret',
      APP_SECRET: 'secret',
      AWS_ACCESS_KEY_ID: 'secret',
      AWS_ACCESS_KEY: 'secret',
      SSH_PRIVATE_KEY: 'secret',
      TLS_PRIVATE_KEY: 'secret',
      TRACEPARENT: '00-ambient-01',
      traceparent: 'lowercase-ambient',
      DISPLAY: ':99',
      WAYLAND_DISPLAY: 'wayland-0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      PIPEWIRE_REMOTE: 'pipewire-0',
      PATH: '/usr/bin',
    });

    expect(result).toEqual({
      DISPLAY: ':99',
      WAYLAND_DISPLAY: 'wayland-0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      PIPEWIRE_REMOTE: 'pipewire-0',
      PATH: '/usr/bin',
    });
  });

  it('does not treat unrelated words containing credential terms as secrets', () => {
    const result = sanitizedChildEnvironment({
      TOKENIZER_PATH: '/opt/tokenizer',
      SECRETARY_MODE: 'on',
      API_KEYBOARD_LAYOUT: 'us',
      ACCESS_KEYBOARD_LAYOUT: 'us',
      PRIVATE_KEYBOARD_MAP: 'us',
      LANG: 'en_US.UTF-8',
    });

    expect(result).toEqual({
      TOKENIZER_PATH: '/opt/tokenizer',
      SECRETARY_MODE: 'on',
      API_KEYBOARD_LAYOUT: 'us',
      ACCESS_KEYBOARD_LAYOUT: 'us',
      PRIVATE_KEYBOARD_MAP: 'us',
      LANG: 'en_US.UTF-8',
    });
  });
});

describe('isCredentialEnvironmentKey', () => {
  it('strips credential shapes and keeps delimiter-bounded lookalikes', () => {
    for (const key of ['AWS_ACCESS_KEY_ID', 'SSH_PRIVATE_KEY', 'OPENAI_TOKEN', 'DB_PASSWORD', 'X_SECRET', 'api_key', 'PGPASSWORD']) {
      expect(isCredentialEnvironmentKey(key), key).toBe(true);
    }
    for (const key of ['TOKENIZER_PATH', 'SECRETARY_MODE', 'ACCESS_KEYBOARD_LAYOUT', 'PRIVATE_KEYBOARD_MAP', 'PATH']) {
      expect(isCredentialEnvironmentKey(key), key).toBe(false);
    }
  });

  it('keeps both child-environment filters in agreement, so neither can drift', () => {
    const base = {
      PATH: '/usr/bin',
      DISPLAY: ':0',
      TOKENIZER_PATH: '/opt/tokenizer',
      SECRETARY_MODE: 'on',
      ACCESS_KEYBOARD_LAYOUT: 'us',
      GITHUB_TOKEN: 'secret',
      AWS_ACCESS_KEY_ID: 'secret',
      SSH_PRIVATE_KEY: 'secret',
      api_key: 'secret',
      TRACEPARENT: '00-ambient-01',
      traceparent: 'lowercase-ambient',
    };

    expect(sanitizedNativeHostEnvironment(base)).toEqual(sanitizedChildEnvironment(base));
  });
});
