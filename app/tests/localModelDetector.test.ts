/**
 * localModelDetector.test.ts — Unit tests for the local model server detector.
 *
 * Verifies that the detector reports unreachable servers as absent (reachable: false)
 * rather than hanging, by probing closed ports.
 */

import { describe, it, expect } from 'vitest';
import {
  detectLocalModelServers,
  getReachableServers,
  isServerReachable,
  type LocalModelServer,
} from '../src/services/localModelDetector';

describe('localModelDetector', () => {
  // Use ports that are guaranteed to be closed on this machine.
  // Port 0 is reserved and will always fail; ports 9-12 are unassigned/reserved.
  const CLOSED_PORTS_CONFIG = {
    ollamaPort: 9,
    lmstudioPort: 10,
    llamacppPort: 11,
    hermesPort: 12,
    timeoutMs: 500, // Very short timeout to ensure fast test execution
  };

  it('reports all servers as unreachable when probing closed ports', async () => {
    const result = await detectLocalModelServers(CLOSED_PORTS_CONFIG);

    // Every server kind should be present in the result
    expect(result).toHaveProperty('ollama');
    expect(result).toHaveProperty('lmstudio');
    expect(result).toHaveProperty('llamacpp');
    expect(result).toHaveProperty('hermes');

    // All should be marked as unreachable (not hanging)
    expect(result.ollama.reachable).toBe(false);
    expect(result.lmstudio.reachable).toBe(false);
    expect(result.llamacpp.reachable).toBe(false);
    expect(result.hermes.reachable).toBe(false);

    // Each should have the correct kind and baseUrl
    expect(result.ollama.kind).toBe('ollama');
    expect(result.lmstudio.kind).toBe('lmstudio');
    expect(result.llamacpp.kind).toBe('llamacpp');
    expect(result.hermes.kind).toBe('hermes');
  });

  it('getReachableServers returns empty array when all are unreachable', async () => {
    const result = await detectLocalModelServers(CLOSED_PORTS_CONFIG);
    const reachable = getReachableServers(result);
    expect(reachable).toEqual([]);
  });

  it('isServerReachable returns false for all kinds when all are unreachable', async () => {
    const result = await detectLocalModelServers(CLOSED_PORTS_CONFIG);
    expect(isServerReachable(result, 'ollama')).toBe(false);
    expect(isServerReachable(result, 'lmstudio')).toBe(false);
    expect(isServerReachable(result, 'llamacpp')).toBe(false);
    expect(isServerReachable(result, 'hermes')).toBe(false);
  });

  it('completes within a bounded time (does not hang)', async () => {
    const start = Date.now();
    await detectLocalModelServers(CLOSED_PORTS_CONFIG);
    const elapsed = Date.now() - start;

    // With 4 parallel probes at 500ms timeout each, should complete well under 2s
    // This assertion proves the detector does not hang on closed ports.
    expect(elapsed).toBeLessThan(2000);
  });

  it('returns correct baseUrl for each server kind', async () => {
    const result = await detectLocalModelServers(CLOSED_PORTS_CONFIG);
    expect(result.ollama.baseUrl).toBe('http://localhost:9');
    expect(result.lmstudio.baseUrl).toBe('http://localhost:10');
    expect(result.llamacpp.baseUrl).toBe('http://localhost:11');
    expect(result.hermes.baseUrl).toBe('http://localhost:12');
  });

  it('unreachable servers have no models or agentName', async () => {
    const result = await detectLocalModelServers(CLOSED_PORTS_CONFIG);
    // TypeScript requires narrowing for discriminated union access
    if (!result.ollama.reachable) expect((result.ollama as { models?: string[] }).models).toBeUndefined();
    if (!result.lmstudio.reachable) expect((result.lmstudio as { models?: string[] }).models).toBeUndefined();
    if (!result.llamacpp.reachable) expect((result.llamacpp as { models?: string[] }).models).toBeUndefined();
    if (!result.hermes.reachable) expect((result.hermes as { agentName?: string }).agentName).toBeUndefined();
  });
});