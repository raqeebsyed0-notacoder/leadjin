/**
 * jurisdiction.test.ts — G7 acceptance (offline, pure, no DB/network).
 * Run: npx vitest run tests/jurisdiction.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  assertJurisdictionSupported,
  bootJurisdiction,
  checkJurisdictionSupported,
  DEFAULT_JURISDICTION,
  getJurisdictionMetadata,
  isJurisdictionCode,
  JURISDICTION_CODES,
  JURISDICTION_ENV_KEY,
  JURISDICTIONS,
  JurisdictionError,
  resolveJurisdiction,
  type JurisdictionCode,
} from '../src/services/jurisdiction.js';

// AE carries a shipped pack; the disabled codes are named per test below.

describe('G7 jurisdiction registry', () => {
  it('exposes exactly the six named codes', () => {
    expect(JURISDICTION_CODES.slice().sort()).toEqual(
      (['SA', 'AE', 'BH', 'KW', 'OM', 'QA'] as JurisdictionCode[]).sort(),
    );
  });

  it('gives every code the six required metadata fields', () => {
    for (const code of JURISDICTION_CODES) {
      expect(Object.keys(JURISDICTIONS[code]).sort()).toEqual(
        ['code', 'data_residency', 'enabled', 'name', 'notes', 'regime'].sort(),
      );
      expect(JURISDICTIONS[code].code).toBe(code);
    }
  });

  it('enables SA and AE, the two codes with a shipped pack', () => {
    expect(DEFAULT_JURISDICTION).toBe('SA');
    expect(getJurisdictionMetadata('SA').enabled).toBe(true);
    expect(getJurisdictionMetadata('SA').regime).toBe('PDPL');
    expect(getJurisdictionMetadata('AE').enabled).toBe(true);
    expect(getJurisdictionMetadata('AE').regime).toBe('UAE PDPL');
    for (const code of JURISDICTION_CODES) {
      expect(JURISDICTIONS[code].enabled).toBe(code === 'SA' || code === 'AE');
    }
  });

  it('recognises the four unverified GCC codes but marks them disabled', () => {
    const UNSUPPORTED: JurisdictionCode[] = ['BH', 'KW', 'OM', 'QA'];
    for (const code of UNSUPPORTED) {
      expect(isJurisdictionCode(code)).toBe(true);
      const meta = getJurisdictionMetadata(code);
      expect(meta.enabled).toBe(false);
      expect(meta.notes).toBe('rules not verified');
    }
  });
});

describe('G7 resolveJurisdiction', () => {
  it('defaults to SA with no env or empty env', () => {
    expect(DEFAULT_JURISDICTION).toBe('SA');
    expect(resolveJurisdiction()).toBe('SA');
    expect(resolveJurisdiction({})).toBe('SA');
    expect(resolveJurisdiction({ [JURISDICTION_ENV_KEY]: '' })).toBe('SA');
  });

  it('accepts a valid override', () => {
    expect(resolveJurisdiction({ [JURISDICTION_ENV_KEY]: 'AE' })).toBe('AE');
    expect(resolveJurisdiction({ [JURISDICTION_ENV_KEY]: 'SA' })).toBe('SA');
  });

  it('refuses an invalid override with a named reason', () => {
    for (const bad of ['XX', 'us', 'pdpl', '1']) {
      expect(() => resolveJurisdiction({ [JURISDICTION_ENV_KEY]: bad })).toThrow(JurisdictionError);
      try {
        resolveJurisdiction({ [JURISDICTION_ENV_KEY]: bad });
        throw new Error('expected refusal');
      } catch (error) {
        expect((error as JurisdictionError).code).toBe('invalid_jurisdiction_override');
      }
    }
  });
});

describe('G7 assertJurisdictionSupported', () => {
  it('accepts the enabled SA code', () => {
    expect(assertJurisdictionSupported('SA')).toMatchObject({ code: 'SA', regime: 'PDPL', enabled: true });
  });

  it('refuses every disabled code with jurisdiction_disabled while recognising it', () => {
    const UNSUPPORTED: JurisdictionCode[] = ['BH', 'KW', 'OM', 'QA'];
    for (const code of UNSUPPORTED) {
      expect(isJurisdictionCode(code)).toBe(true);
      expect(() => assertJurisdictionSupported(code)).toThrow(JurisdictionError);
      try {
        assertJurisdictionSupported(code);
        throw new Error('expected refusal');
      } catch (error) {
        expect((error as JurisdictionError).code).toBe('jurisdiction_disabled');
      }
      expect(checkJurisdictionSupported(code)).toEqual({ supported: false, reason: 'jurisdiction_disabled' });
    }
  });

  it('refuses unknown values with unknown_jurisdiction', () => {
    for (const bad of ['XX', 'us', '', 7, undefined, null]) {
      expect(() => assertJurisdictionSupported(bad)).toThrow(JurisdictionError);
      try {
        assertJurisdictionSupported(bad);
        throw new Error('expected refusal');
      } catch (error) {
        expect((error as JurisdictionError).code).toBe('unknown_jurisdiction');
      }
      expect(checkJurisdictionSupported(bad)).toEqual({ supported: false, reason: 'unknown_jurisdiction' });
    }
  });
});

describe('G7 boot validation', () => {
  it('boots to SA by default', () => {
    expect(bootJurisdiction({})).toMatchObject({ code: 'SA', enabled: true });
  });

  it('accepts a valid override at boot', () => {
    expect(bootJurisdiction({ [JURISDICTION_ENV_KEY]: 'SA' }).code).toBe('SA');
  });

  it('rejects a recognised-but-disabled override at boot', () => {
    try {
      bootJurisdiction({ [JURISDICTION_ENV_KEY]: 'BH' });
      throw new Error('expected refusal');
    } catch (error) {
      expect((error as JurisdictionError).code).toBe('jurisdiction_disabled');
    }
  });

  it('rejects an unknown override at boot', () => {
    try {
      bootJurisdiction({ [JURISDICTION_ENV_KEY]: 'ZZ' });
      throw new Error('expected refusal');
    } catch (error) {
      expect((error as JurisdictionError).code).toBe('invalid_jurisdiction_override');
    }
  });
});
