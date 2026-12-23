import { afterEach, describe, expect, it } from 'vitest';
import { buildOpenAIRequest, callAIWithRetry } from '../src/lib/ai-client';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('buildOpenAIRequest', () => {
  it('uses Kimi K3.1 Pro fixed sampling parameters', () => {
    process.env.THIRD_MODEL_API_KEY = 'test-key';
    process.env.THIRD_MODEL_BASE_URL = 'https://api.moonshot.cn/v1';
    process.env.THIRD_MODEL_NAME = 'kimi-k3.1-pro';
    process.env.THIRD_MODEL_REASONING_EFFORT = 'low';
    process.env.THIRD_MODEL_MAX_COMPLETION_TOKENS = '4096';

    const request = buildOpenAIRequest('续写一段', undefined, 700, undefined, false, 0.4, 'tertiary');
    const body = JSON.parse(request.body);

    expect(body.model).toBe('kimi-k3.1-pro');
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.frequency_penalty).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.max_completion_tokens).toBe(4096);
    expect(body.reasoning_effort).toBe('low');
  });

  it('uses GLM-5.3 reasoning parameters without competing sampling controls', () => {
    process.env.THIRD_MODEL_API_KEY = 'test-key';
    process.env.THIRD_MODEL_BASE_URL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1';
    process.env.THIRD_MODEL_NAME = 'glm-5.3';
    process.env.THIRD_MODEL_REASONING_EFFORT = 'low';
    process.env.THIRD_MODEL_MAX_COMPLETION_TOKENS = '4096';

    const request = buildOpenAIRequest('续写一段', undefined, 700, undefined, false, 0.4, 'tertiary');
    const body = JSON.parse(request.body);

    expect(body.model).toBe('glm-5.3');
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.frequency_penalty).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.max_completion_tokens).toBe(4096);
    expect(body.reasoning_effort).toBe('low');
  });

  it('keeps explicit sampling parameters for the primary model', () => {
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_BASE_URL = 'https://api.example.com/v1';
    process.env.AI_MODEL = 'primary-model';

    const request = buildOpenAIRequest('续写一段', undefined, 700, undefined, false, 0.3, 'primary');
    const body = JSON.parse(request.body);

    expect(body.model).toBe('primary-model');
    expect(body.temperature).toBe(0.3);
    expect(body.top_p).toBe(0.85);
    expect(body.frequency_penalty).toBe(0.3);
    expect(body.max_tokens).toBe(700);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it('does not retry a 402 insufficient-balance response', async () => {
    let calls = 0;
    const request = async () => {
      calls += 1;
      return new Response('{"error":{"message":"Insufficient Balance"}}', { status: 402 });
    };

    await expect(callAIWithRetry(request)).rejects.toThrow('AI API error 402');
    expect(calls).toBe(1);
  });
});
