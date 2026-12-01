import {
  CandidateLoopError,
  outputSchemaFor,
  PERSONA_PRESETS,
  runCandidateLoop,
  searchOrders,
  type GenContext,
} from "@crm/domain";
import { ProviderError, type AiCallRecord, type CandidateGenerator, type CandidateGeneratorInput, type TextModel } from "../ports.js";

/** 순서 탐색에 쓸 페르소나 힌트(직접 작성 페르소나는 힌트 없음) */
function hintFor(persona: string) {
  return PERSONA_PRESETS.find((p) => p.key === persona)?.orderHint ?? { front: { types: [], roleTags: [] }, back: { types: [], roleTags: [] } };
}

/** 텍스트 모델로 독립 전략 후보 생성 루프(F-11)를 돌리는 생성기 */
export class LoopCandidateGenerator implements CandidateGenerator {
  constructor(private readonly model: TextModel) {}

  async generate(input: CandidateGeneratorInput) {
    const brief = input.brief as GenContext["brief"];
    let allowedOrders: string[][] | undefined;
    let relaxedThreshold: number | undefined;
    if (input.stage === "order") {
      const r = searchOrders(input.pods, brief.intensity ?? "medium", hintFor(brief.persona), input.candidateCount);
      allowedOrders = r.orders;
      relaxedThreshold = r.relaxedThreshold;
    }
    const ctx: GenContext = {
      stage: input.stage,
      locale: input.baseLocale,
      pods: input.pods,
      slots: input.slots,
      products: input.products,
      brief,
      selected: input.selected,
      ...(allowedOrders ? { allowedOrders } : {}),
    };
    const calls: AiCallRecord[] = [];
    // 후보 자리별 마지막 성공 호출. 루프가 그 자리를 다시 부르면 이전 호출은 검증 실패(invalid)로 기록합니다(4.7).
    const lastOk = new Map<number, AiCallRecord>();
    try {
      const result = await runCandidateLoop(
        ctx,
        input.candidateCount,
        (i) => ({
          ...(input.feedback[i] ? { feedback: input.feedback[i] } : {}),
          rejectPatterns: input.rejectPatterns,
          reviewerFeedback: input.reviewerFeedback,
          ...(input.rag?.positions.includes(i) ? { rag: input.rag.section } : {}),
        }),
        async (c) => {
          const prev = lastOk.get(c.index);
          if (prev && c.reason !== "initial") {
            prev.outcome = "invalid";
            prev.errorCode = c.reason === "invalid" ? "validation" : c.reason;
          }
          try {
            const out = await this.model.generateJson({
              purpose: `generate.${input.stage}`,
              system: c.prompt.system,
              user: c.prompt.user,
              schemaName: `${input.stage}_candidate`,
              schema: outputSchemaFor(input.stage, input.slots),
              attempt: { variant_index: c.index, round: c.round, reason: c.reason },
            });
            calls.push(...out.calls);
            const ok = out.calls.at(-1);
            if (ok) lastOk.set(c.index, ok);
            return out.data;
          } catch (err) {
            if (err instanceof ProviderError) calls.push(...err.calls);
            throw err;
          }
        },
        relaxedThreshold ? { relaxedThreshold } : {},
      );
      return {
        variants: result.candidates.map((c) => ({ title: c.title, strategy: c.strategy, reason: c.reason, payload: c.payload })),
        calls,
        report: { diversity: result.diversity, rounds: result.rounds, callCount: result.callCount },
      };
    } catch (err) {
      if (err instanceof CandidateLoopError) throw new ProviderError("invalid", err.message, calls);
      if (err instanceof ProviderError) throw new ProviderError(err.kind, err.message, calls);
      throw err;
    }
  }
}
