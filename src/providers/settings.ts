import { z } from 'zod';

/** The settings that are about one provider. */
export const providerSettings = {
  'limits.claude-endpoint': {
    schema: z.boolean(),
    default: false as boolean,
    description:
      'ask Anthropic for the plan’s limits with your own sign-in. The address is not documented and can change; check that your terms allow it',
  },
} as const;
