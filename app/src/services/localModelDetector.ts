/**
 * localModelDetector.ts — Local model server detector for LeadJin.
 *
 * Detects reachable local model servers on this machine:
 * - Ollama (default port 11434, probes /api/tags)
 * - LM Studio (default port 1234, probes /v1/models)
 * - llama.cpp server (default port 8080, probes /v1/models)
 * - Hermes-managed engine (default port 8642, probes /health)
 *
 * All probes use a short timeout and never hang. Unreachable servers are
 * reported as absent, not as errors.
 */

export type LocalModelServer =
  | { kind: 'ollama'; baseUrl: string; reachable: true; models?: string[] }
  | { kind: 'ollama'; baseUrl: string; reachable: false }
  | { kind: 'lmstudio'; baseUrl: string; reachable: true; models?: string[] }
  | { kind: 'lmstudio'; baseUrl: string; reachable: false }
  | { kind: 'llamacpp'; baseUrl: string; reachable: true; models?: string[] }
  | { kind: 'llamacpp'; baseUrl: string; reachable: false }
  | { kind: 'hermes'; baseUrl: string; reachable: true; agentName?: string }
  | { kind: 'hermes'; baseUrl: string; reachable: false };

export type DetectorConfig = {
  ollamaPort?: number;
  lmstudioPort?: number;
  llamacppPort?: number;
  hermesPort?: number;
  timeoutMs?: number;
};

const DEFAULT_CONFIG: Required<DetectorConfig> = {
  ollamaPort: 11434,
  lmstudioPort: 1234,
  llamacppPort: 8080,
  hermesPort: 8642,
  timeoutMs: 2000,
};

/**
 * Probe a single URL with a short timeout.
 * Returns the parsed JSON on success, null on any failure (timeout, network error, non-2xx).
 */
async function probeJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe Ollama at the given base URL.
 * Ollama exposes /api/tags which returns { models: [{ name, ... }] }.
 */
async function probeOllama(baseUrl: string, timeoutMs: number): Promise<LocalModelServer> {
  const url = `${baseUrl.replace(/\/$/, '')}/api/tags`;
  const data = await probeJson<{ models?: Array<{ name: string }> }>(url, timeoutMs);
  if (data?.models) {
    return { kind: 'ollama', baseUrl, reachable: true, models: data.models.map((m) => m.name) };
  }
  return { kind: 'ollama', baseUrl, reachable: false };
}

/**
 * Probe LM Studio or llama.cpp server at the given base URL.
 * Both expose an OpenAI-compatible /v1/models endpoint.
 */
async function probeOpenAiCompatible(
  kind: 'lmstudio' | 'llamacpp',
  baseUrl: string,
  timeoutMs: number,
): Promise<LocalModelServer> {
  const url = `${baseUrl.replace(/\/$/, '')}/v1/models`;
  const data = await probeJson<{ data?: Array<{ id: string }> }>(url, timeoutMs);
  if (data?.data) {
    return { kind, baseUrl, reachable: true, models: data.data.map((m) => m.id) };
  }
  return { kind, baseUrl, reachable: false };
}

/**
 * Probe Hermes API server at the given base URL.
 * Hermes exposes /health and /v1/models (model ID = agent name).
 */
async function probeHermes(baseUrl: string, timeoutMs: number): Promise<LocalModelServer> {
  const url = `${baseUrl.replace(/\/$/, '')}/health`;
  const data = await probeJson<{ status?: string; agent?: string }>(url, timeoutMs);
  if (data?.status === 'ok' || data?.status === 'healthy') {
    // Try to get the agent name from /v1/models
    const modelsUrl = `${baseUrl.replace(/\/$/, '')}/v1/models`;
    const modelsData = await probeJson<{ data?: Array<{ id: string }> }>(modelsUrl, timeoutMs);
    return {
      kind: 'hermes',
      baseUrl,
      reachable: true,
      agentName: modelsData?.data?.[0]?.id,
    };
  }
  return { kind: 'hermes', baseUrl, reachable: false };
}

/**
 * Detect all known local model servers.
 * Returns a map of server kind to its probe result.
 * Never throws; unreachable servers are marked reachable: false.
 */
export async function detectLocalModelServers(
  config: DetectorConfig = {},
): Promise<Record<LocalModelServer['kind'], LocalModelServer>> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const baseUrls = {
    ollama: `http://localhost:${cfg.ollamaPort}`,
    lmstudio: `http://localhost:${cfg.lmstudioPort}`,
    llamacpp: `http://localhost:${cfg.llamacppPort}`,
    hermes: `http://localhost:${cfg.hermesPort}`,
  };

  const [ollama, lmstudio, llamacpp, hermes] = await Promise.all([
    probeOllama(baseUrls.ollama, cfg.timeoutMs),
    probeOpenAiCompatible('lmstudio', baseUrls.lmstudio, cfg.timeoutMs),
    probeOpenAiCompatible('llamacpp', baseUrls.llamacpp, cfg.timeoutMs),
    probeHermes(baseUrls.hermes, cfg.timeoutMs),
  ]);

  return { ollama, lmstudio, llamacpp, hermes };
}

/**
 * Get only the reachable servers from a detection result.
 */
export function getReachableServers(
  result: Awaited<ReturnType<typeof detectLocalModelServers>>,
): LocalModelServer[] {
  return Object.values(result).filter((s) => s.reachable);
}

/**
 * Check if a specific server kind is reachable.
 */
export function isServerReachable(
  result: Awaited<ReturnType<typeof detectLocalModelServers>>,
  kind: LocalModelServer['kind'],
): boolean {
  return result[kind]?.reachable ?? false;
}