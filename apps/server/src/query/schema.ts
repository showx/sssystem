import type { AnalysisQuery, DrillSelector } from '@gda/shared';
import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d + 'T00:00:00Z')), '日期不合法');
const bound = z.union([
  z.object({ type: z.literal('abs'), date }),
  z.object({ type: z.literal('rel'), days: z.number().int().min(0).max(3650) }),
]);
export const rangeSchema = z.object({ start: bound, end: bound });

const name = z.string().min(1).max(64);
const prop = z.object({ scope: z.enum(['event', 'user']), name });
const filterItem = z.object({
  prop,
  op: z.enum(['eq', 'neq', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', 'between', 'is_true', 'is_false', 'has', 'not_has', 'is_set', 'not_set']),
  values: z.array(z.union([z.string().max(2048), z.number()])).max(500).optional(),
});
const filter = z.object({ relation: z.enum(['and', 'or']), items: z.array(filterItem).max(50) });
const step = z.object({ event: name, filter: filter.optional(), label: z.string().max(100).optional() });

const eventQuery = z.object({
  type: z.literal('event'),
  metrics: z
    .array(
      z.object({
        event: name,
        agg: z.enum(['total', 'users', 'per_user', 'sum', 'avg', 'max', 'min', 'distinct', 'sum_per_user']),
        prop: name.optional(),
        filter: filter.optional(),
        label: z.string().max(100).optional(),
      }),
    )
    .min(1, '至少需要一个指标')
    .max(10),
  range: rangeSchema,
  interval: z.enum(['hour', 'day', 'week', 'month', 'total']),
  filter: filter.optional(),
  groupBy: z.array(prop).max(3).optional(),
  newUserOnly: z.boolean().optional(),
});

const funnelQuery = z.object({
  type: z.literal('funnel'),
  steps: z.array(step).min(2, '漏斗至少需要两个步骤').max(30),
  range: rangeSchema,
  window: z.object({ value: z.number().int().min(1).max(260000), unit: z.enum(['minute', 'hour', 'day']) }),
  filter: filter.optional(),
  groupBy: prop.optional(),
  newUserOnly: z.boolean().optional(),
});

const retentionQuery = z.object({
  type: z.literal('retention'),
  initial: step,
  returning: step,
  range: rangeSchema,
  days: z.number().int().min(1).max(90),
  filter: filter.optional(),
  groupBy: prop.optional(),
  newUserOnly: z.boolean().optional(),
});

export const querySchema = z.discriminatedUnion('type', [eventQuery, funnelQuery, retentionQuery]) satisfies z.ZodType<AnalysisQuery>;

export const drillSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), metric: z.number().int().min(0), bucket: z.string().max(32).optional(), group: z.array(z.string()).max(3).optional() }),
  z.object({ type: z.literal('funnel'), step: z.number().int().min(1).max(30), kind: z.enum(['reached', 'lost']), group: z.string().optional() }),
  z.object({
    type: z.literal('retention'),
    date: date.optional(),
    day: z.union([z.number().int().min(0).max(90), z.literal('init')]),
    kind: z.enum(['retained', 'lost']).optional(),
    group: z.string().optional(),
  }),
]) satisfies z.ZodType<DrillSelector>;
