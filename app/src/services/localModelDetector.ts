/**
 * localModelDetector.ts — local model engine detector for LeadJin.
 *
 * Probes the well-known local engine endpoints on loopback. Every probe has a
 * hard per-probe timeout and the whole probe has a total budget below 3 s.
 * There are no retries: a failed or timed-out probe is reported as not
 * detected on the first attempt only.
 *
 *   Ollama    http://127.0.0.1:11434/api/tags   -> { models: [{ name | model }] }
 *   LM Studio http://127.0.0.1:1234/v1/models   -> { data: [{ id }] }
 *   llama.cpp http://127.0.0.1:8080/v1/models   -> { data: [{ id }] }
 *   Hermes    <hermesEndpoint>/health + /v1/models
 *
 * The Hermes endpoint is configuration, never a guessed port: when no endpoint
 * is configured Hermes is reported as not detected without being probed.
 */

export type EngineKind = 'ollama' | 'lmstudio' | 'llamacpp' | 'hermes';

export type NotDetectedReason =
  | 'endpoint_not_configured'
  | 'unreachable'
  | 'timeout'
  | 'budget_exceeded'
  | 'invalid_response';

export interface EngineDetection {
  engine: EngineKind;
  /** Base URL probed ('' for Hermes when no endpoint is configured). */
  endpoint: string;
  detected: boolean;
  /** Model ids/names listed by the engine; empty when not detected. */
  models: string[];
  reason?: NotDetectedReason;
}

export interface LocalEngineDetection {
  /** One entry per engine, in fixed order: ollama, lmstudio, llamacpp, hermes. */
  engines: EngineDetection[];
  /** Only the engines with detected: true. */
  detected: EngineDetection[];
  /** Wall-clock time for the whole probe, in ms. */
  elapsedMs: number;
  /** Total budget that was applied, in ms. */
  budgetMs: number;
}

export interface DetectorConfig {
  ollamaPort?: number;
  lmstudioPort?: number;
  llamacppPort?: number;
  /**
   * Full base URL of the Hermes-managed engine, e.g. "http://127.0.0.1:8642".
   * No default port is assumed; omit it to leave Hermes undetected.
   */
  hermesEndpoint?: string;
  /** Hard per-probe timeout in ms (default 700). */
  probeTimeoutMs?: number;
  /** Total budget for every probe combined, in ms (default 2500, under 3000). */
  budgetMs?: number;
  /** Injectable fetch for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_PORTS = {
  ollama: 11434,
  lmstudio: 1234,
  llamacpp: 8080,
} as const;

const DEFAULT_PROBE_TIMEOUT_MS = 700;
const DEFAULT_BUDGET_MS = 2500;

const HERMES_HEALTH_PATH = '/health';
const HERMES_MODELS_PATH = '/v1/models';

type ProbeFailureReason = Exclude<NotDetectedReason, 'endpoint_not_configured'>;

type ProbeOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; reason: ProbeFailureReason };

interface ProbeDeps {
  fetchImpl: typeof fetch;
  /** Hard per-probe timeout. */
  timeoutMs: number;
  /** Absolute wall-clock deadline for the whole probe run. */
  deadline: number;
  /** Shared signal: aborts when the total budget is exhausted. */
  budgetSignal: AbortSignal;
}

/**
 * One HTTP GET with a hard per-probe timeout and a shared budget abort.
 * Exactly one attempt is made — no retries.
 */
async function probeJson<T>(url: string, deps: ProbeDeps): Promise<ProbeOutcome<T>> {
  const remaining = deps.deadline - Date.now();
  if (remaining <= 0 || deps.budgetSignal.aborted) {
    return { kind: 'error', reason: 'budget_exceeded' };
  }

  const timeoutMs = Math.min(deps.timeoutMs, remaining);
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onBudgetAbort = () => controller.abort();
  if (deps.budgetSignal.aborted) {
    onBudgetAbort();
  } else {
    deps.budgetSignal.addEventListener('abort', onBudgetAbort, { once: true });
  }

  try {
    const res = await deps.fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { kind: 'error', reason: 'unreachable' };

    const text = await res.text();
    try {
      return { kind: 'ok', value: JSON.parse(text) as T };
    } catch {
      return { kind: 'error', reason: 'invalid_response' };
    }
  } catch {
    if (timedOut) return { kind: 'error', reason: 'timeout' };
    if (deps.budgetSignal.aborted) return { kind: 'error', reason: 'budget_exceeded' };
    return { kind: 'error', reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
    deps.budgetSignal.removeEventListener('abort', onBudgetAbort);
  }
}

interface TagsResponse {
  models?: Array<{ name?: string; model?: string }>;
}

interface OpenAiModelsResponse {
  data?: Array<{ id?: string }>;
}

interface HermesHealthResponse {
  status?: string | boolean;
}

function parseOllamaModels(body: unknown): string[] | null {
  const models = (body as TagsResponse | null | undefined)?.models;
  if (!Array.isArray(models)) return null;
  return models
    .map((model) =>
      model && typeof model === 'object' ? model.name ?? model.model ?? '' : '',
    )
    .filter((name): name is string => name.length > 0);
}

function parseOpenAiModels(body: unknown): string[] | null {
  const data = (body as OpenAiModelsResponse | null | undefined)?.data;
  if (!Array.isArray(data)) return null;
  return data
    .map((model) => (model && typeof model === 'object' ? model.id ?? '' : ''))
    .filter((id): id is string => id.length > 0);
}

function notDetected(
  engine: EngineKind,
  endpoint: string,
  reason: NotDetectedReason,
): EngineDetection {
  return { engine, endpoint, detected: false, models: [], reason };
}

async function probeOllama(
  baseUrl: string,
  deps: ProbeDeps,
): Promise<EngineDetection> {
  const endpoint = `${baseUrl}/api/tags`;
  const outcome = await probeJson<TagsResponse>(endpoint, deps);
  if (outcome.kind === 'error') return notDetected('ollama', endpoint, outcome.reason);

  const models = parseOllamaModels(outcome.value);
  if (!models) return notDetected('ollama', endpoint, 'invalid_response');
  return { engine: 'ollama', endpoint, detected: true, models };
}

async function probeOpenAiCompatible(
  engine: 'lmstudio' | 'llamacpp',
  baseUrl: string,
  deps: ProbeDeps,
): Promise<EngineDetection> {
  const endpoint = `${baseUrl}/v1/models`;
  const outcome = await probeJson<OpenAiModelsResponse>(endpoint, deps);
  if (outcome.kind === 'error') return notDetected(engine, endpoint, outcome.reason);

  const models = parseOpenAiModels(outcome.value);
  if (!models) return notDetected(engine, endpoint, 'invalid_response');
  return { engine, endpoint, detected: true, models };
}

async function probeHermes(
  endpoint: string | undefined,
  deps: ProbeDeps,
): Promise<EngineDetection> {
  if (!endpoint) {
    // Never guess a port for the Hermes-managed engine.
    return notDetected('hermes', '', 'endpoint_not_configured');
  }

  const base = endpoint.replace(/\/+$/, '');
  const healthEndpoint = `${base}${HERMES_HEALTH_PATH}`;
  const health = await probeJson<HermesHealthResponse>(healthEndpoint, deps);
  if (health.kind === 'error') return notDetected('hermes', healthEndpoint, health.reason);

  const status = health.value?.status;
  const healthy = status === 'ok' || status === 'healthy' || status === true;
  if (!healthy) {
    return notDetected('hermes', healthEndpoint, 'invalid_response');
  }

  // Liveness confirmed; models are listed when the endpoint exposes them.
  const modelsEndpoint = `${base}${HERMES_MODELS_PATH}`;
  const modelsOutcome = await probeJson<OpenAiModelsResponse>(modelsEndpoint, deps);
  const models =
    modelsOutcome.kind === 'ok' ? parseOpenAiModels(modelsOutcome.value) : null;

  return {
    engine: 'hermes',
    endpoint: base,
    detected: true,
    models: models ?? [],
  };
}

/**
 * Probe every known local engine. Never throws: any probe failure is reported
 * as `detected: false` with a reason. The whole call is bounded by `budgetMs`
 * (default 2500 ms) and each individual probe by `probeTimeoutMs` (default 700 ms).
 */
export async function detectLocalEngines(
  config: DetectorConfig = {},
): Promise<LocalEngineDetection> {
  const probeTimeoutMs = config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const budgetMs = Math.max(0, config.budgetMs ?? DEFAULT_BUDGET_MS);
  const fetchImpl = config.fetchImpl ?? fetch;

  const started = Date.now();
  const deadline = started + budgetMs;
  const budgetController = new AbortController();
  const budgetTimer = setTimeout(() => budgetController.abort(), budgetMs);

  const deps: ProbeDeps = {
    fetchImpl,
    timeoutMs: probeTimeoutMs,
    deadline,
    budgetSignal: budgetController.signal,
  };

  try {
    const ollamaBase = `http://127.0.0.1:${config.ollamaPort ?? DEFAULT_PORTS.ollama}`;
    const lmstudioBase = `http://127.0.0.1:${config.lmstudioPort ?? DEFAULT_PORTS.lmstudio}`;
    const llamacppBase = `http://127.0.0.1:${config.llamacppPort ?? DEFAULT_PORTS.llamacpp}`;

    const [ollama, lmstudio, llamacpp, hermes] = await Promise.all([
      probeOllama(ollamaBase, deps),
      probeOpenAiCompatible('lmstudio', lmstudioBase, deps),
      probeOpenAiCompatible('llamacpp', llamacppBase, deps),
      probeHermes(config.hermesEndpoint, deps),
    ]);

    const engines: EngineDetection[] = [ollama, lmstudio, llamacpp, hermes];
    return {
      engines,
      detected: engines.filter((engine) => engine.detected),
      elapsedMs: Date.now() - started,
      budgetMs,
    };
  } finally {
    clearTimeout(budgetTimer);
  }
}

/** The engines that were detected. */
export function getDetectedEngines(
  detection: LocalEngineDetection,
): EngineDetection[] {
  return detection.detected;
}

/** Whether a specific engine was detected. */
export function isEngineDetected(
  detection: LocalEngineDetection,
  engine: EngineKind,
): boolean {
  return detection.engines.some(
    (entry) => entry.engine === engine && entry.detected,
  );
}
