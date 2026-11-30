import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type PiModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export interface ModelOptions {
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  providerId?: string;
  runtime?: ModelRuntime;
  contextWindow?: number;
  maxTokens?: number;
}

export interface BlegalModelResult {
  model: PiModel;
  modelRuntime: ModelRuntime;
}

/**
 * 1. OpenAI (hoặc OpenRouter / CrewRoute / Custom endpoint)
 */
export async function getOpenAIModel(options: ModelOptions = {}): Promise<BlegalModelResult> {
  const modelRuntime = options.runtime ?? (await ModelRuntime.create());
  const modelId = options.modelId ?? "gpt-4o";

  // Nếu có truyền baseUrl riêng (ví dụ CrewRoute, OpenRouter, Proxy):
  if (options.baseUrl || options.providerId) {
    const providerId = options.providerId ?? "custom-openai";
    modelRuntime.registerProvider(providerId, {
      baseUrl: options.baseUrl,
      apiKey: options.apiKey || process.env.OPENAI_API_KEY,
      api: "openai-completions",
      models: [
        {
          id: modelId,
          name: modelId,
          api: "openai-completions",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: options.contextWindow ?? 128000,
          maxTokens: options.maxTokens ?? 8192,
        },
      ],
    });
    return { model: modelRuntime.getModel(providerId, modelId)!, modelRuntime };
  }

  // Nếu là OpenAI chính hãng: Lấy thẳng từ hàng có sẵn của Pi!
  if (options.apiKey) {
    modelRuntime.registerProvider("openai", { apiKey: options.apiKey });
  }
  const model = modelRuntime.getModel("openai", modelId);
  if (!model) throw new Error(`Model ${modelId} không có sẵn trong Pi.`);
  return { model, modelRuntime };
}

/**
 * 2. Claude (Anthropic) - Lấy thẳng từ Pi
 */
export async function getClaudeModel(options: ModelOptions = {}): Promise<BlegalModelResult> {
  const modelRuntime = options.runtime ?? (await ModelRuntime.create());
  const modelId = options.modelId ?? "claude-sonnet-4-5";

  if (options.apiKey || options.baseUrl) {
    modelRuntime.registerProvider("anthropic", {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
    });
  }
  const model = modelRuntime.getModel("anthropic", modelId);
  if (!model) throw new Error(`Model ${modelId} không có sẵn trong Pi.`);
  return { model, modelRuntime };
}

/**
 * 3. Gemini (Google) - Lấy thẳng từ Pi
 */
export async function getGeminiModel(options: ModelOptions = {}): Promise<BlegalModelResult> {
  const modelRuntime = options.runtime ?? (await ModelRuntime.create());
  const modelId = options.modelId ?? "gemini-2.5-flash";

  if (options.apiKey || options.baseUrl) {
    modelRuntime.registerProvider("google", {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
    });
  }
  const model = modelRuntime.getModel("google", modelId);
  if (!model) throw new Error(`Model ${modelId} không có sẵn trong Pi.`);
  return { model, modelRuntime };
}

/**
 * 4. Hàm cấu hình sẵn riêng cho Blegal
 * Gọi getOpenAIModel() với các tham số mặc định của Blegal (CrewRoute DeepSeek).
 * Sau này nếu muốn custom model riêng cho Blegal, chỉ cần sửa tại đây.
 */
export async function getBlegalModel(options: ModelOptions = {}): Promise<BlegalModelResult> {
  const apiKey = options.apiKey ?? process.env.CREWROUTE_API_KEY?.trim();
  if (!apiKey) throw new Error("Thiếu biến môi trường CREWROUTE_API_KEY");
  return getOpenAIModel({
    providerId: options.providerId ?? "crewroute",
    modelId: options.modelId ?? "sonnet",
    baseUrl: options.baseUrl ?? (process.env.CREWROUTE_BASE_URL || "https://crewroute.aibachkhoa.com/v1"),
    apiKey,
    contextWindow: options.contextWindow ?? 70000,
    maxTokens: options.maxTokens ?? 8192,
    runtime: options.runtime,
  });
}
