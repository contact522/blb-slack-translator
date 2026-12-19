// OpenAI Responses API 호출. PAID_API_ENABLED=true 일 때만 쓰인다.
// Lark 번역봇(blb-lark-translator)과 같은 방식: 구조화 출력, 오염된 출력 감지 후 1회 재시도, 429 재시도.
import { buildTranslationPrompt, isWrongScript } from './core.mjs';

export class TranslationError extends Error {}

// 모델이 번역 대신 지시문·스키마 이야기를 내놓은 경우를 잡는다. 원문에 같은 표현이 있으면 통과.
const SUSPICIOUS = [
  /malformed\s+json/i,
  /\bmust\s+output\b/i,
  /\bassistant\s+content(?:\s+type)?\b/i,
  /\bexact\s+schema\b/i,
  /\b(?:system|developer|assistant)\s+(?:message|content|role)\b/i,
  /(?:\}\s*){3,}/,
];

export function isSuspiciousTranslation(original, translated) {
  if (typeof translated !== 'string' || !translated.trim()) return true;
  return SUSPICIOUS.some((p) => p.test(translated) && !p.test(original));
}

function extractOutputText(data) {
  if (typeof data.output_text === 'string') return data.output_text;
  for (const item of data.output ?? []) {
    for (const c of item.content ?? []) {
      if (c.type === 'output_text' && typeof c.text === 'string') return c.text;
    }
  }
  return '';
}

export function createOpenAITranslator({
  apiKey,
  model,
  fetchImpl = fetch,
  timeoutMs = 30_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  async function request(body) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let res;
      try {
        res = await fetchImpl('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new TranslationError(`network: ${err.name}`);
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;

      const code = data?.error?.code ?? data?.error?.type ?? '';
      if (res.status !== 429) throw new TranslationError(`http ${res.status} ${code}`.trim());
      // 2026-12-19 크레딧이 바닥나 code 가 credit_balance_exhausted 로 왔는데(type 은 insufficient_quota)
      // 예전 정규식에 안 걸려 «rate_limited» 로 잘못 분류되고 헛재시도만 했다. code·type 을 모두 보고 크레딧 소진 계열을 한꺼번에 잡는다.
      const kind = `${data?.error?.code ?? ''} ${data?.error?.type ?? ''}`;
      if (/insufficient_quota|credit_balance_exhausted|billing|usage_limit/i.test(kind)) throw new TranslationError('quota');
      if (attempt === 2) throw new TranslationError('rate_limited');
      await sleep(1200 * 2 ** attempt);
    }
    throw new TranslationError('rate_limited');
  }

  return async function translate({ text, targetCode, context }) {
    const { system, user } = buildTranslationPrompt({ text, targetCode, context });
    const body = {
      model,
      reasoning: { effort: 'none' },
      instructions: system,
      input: user,
      text: {
        format: {
          type: 'json_schema',
          name: 'translation',
          strict: true,
          schema: {
            type: 'object',
            properties: { translation: { type: 'string' } },
            required: ['translation'],
            additionalProperties: false,
          },
        },
      },
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const data = await request(body);
      let out;
      try {
        out = String(JSON.parse(extractOutputText(data)).translation ?? '').trim();
      } catch {
        out = '';
      }
      if (!isSuspiciousTranslation(text, out) && !isWrongScript(out, targetCode)) return out;
    }
    throw new TranslationError('rejected output');
  };
}
