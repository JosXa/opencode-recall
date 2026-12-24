import { Rpc } from '@opencode/plugin/rpc'

export const isRpcUnavailable = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'type' in error && error.type === 'rpc.unavailable'

export const isRpcMethodNotFound = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'type' in error &&
  error.type === 'rpc.method_not_found'

export function autocompleteErrorMessage(error: unknown): string {
  // The native RPC client rejects with serialized objects rather than Error instances.
  if (typeof error === 'object' && error !== null) {
    if (isRpcUnavailable(error))
      return 'Recall autocomplete is not enabled on the connected server. Enable it in that server’s Recall plugin settings and reopen OpenCode.'
    if ('message' in error && typeof error.message === 'string' && error.message.trim())
      return error.message
    return 'Recall autocomplete request failed.'
  }
  return String(error)
}

export const situationLimit = 6000

export function situationText(text: string): string {
  if (text.length <= situationLimit) return text
  const head = `${text.slice(0, 2000)}\n…\n`
  return head + text.slice(head.length - situationLimit)
}

export interface SuggestInput {
  readonly sessionID: string
  readonly visibleOnly?: boolean
  readonly situation: string
  readonly previousUser?: string
  readonly recentUsers?: readonly string[]
  readonly directory?: string
  readonly text: string
  readonly afterCursor?: string
  readonly mode: 'typing' | 'next'
  readonly streamID?: string
}

export interface SuggestOutput {
  readonly text: string
  readonly continuations?: readonly string[]
  readonly forks?: readonly number[]
  readonly notice?: string
  readonly refined?: boolean
}

export interface RefineInput extends SuggestInput {
  /** The visible suggestion was carried or cached, so no fresh fast call used these examples. */
  readonly cachedSuggestion?: boolean
}

export type AutocompletePresence = 'focused' | 'visible' | 'background' | 'unknown'

export interface SetPresenceInput {
  readonly sessionID: string
  readonly presence: AutocompletePresence
}

export interface WarmExamplesInput {
  readonly sessionID: string
  readonly text: string
  readonly directory?: string
  readonly situation?: string
}

const input = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionID: { type: 'string' },
    visibleOnly: { type: 'boolean' },
    situation: { type: 'string', maxLength: situationLimit },
    previousUser: { type: 'string', maxLength: 1000 },
    recentUsers: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 500 } },
    directory: { type: 'string', maxLength: 500 },
    text: { type: 'string', maxLength: 4000 },
    afterCursor: { type: 'string', maxLength: 4000 },
    mode: { type: 'string', enum: ['typing', 'next'] },
    streamID: { type: 'string' },
  },
  required: ['sessionID', 'situation', 'text', 'mode'],
} as const
const output = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
    continuations: { type: 'array', maxItems: 7, items: { type: 'string' } },
    forks: { type: 'array', maxItems: 32, items: { type: 'number' } },
    notice: { type: 'string' },
    refined: { type: 'boolean' },
  },
  required: ['text'],
} as const
const errors = { generation: { type: 'null' } } as const

export const Autocomplete = Rpc.define({
  id: 'josxa.recall.autocomplete',
  events: {
    delta: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          streamID: { type: 'string' },
          text: { type: 'string' },
          forks: { type: 'array', maxItems: 32, items: { type: 'number' } },
        },
        required: ['streamID', 'text'],
      },
    },
    presence: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionID: { type: 'string' },
          presence: { type: 'string', enum: ['focused', 'visible', 'background', 'unknown'] },
        },
        required: ['sessionID', 'presence'],
      },
    },
  },
  methods: {
    prepare: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        additionalProperties: false,
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
      },
    },
    setPresence: {
      input: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionID: { type: 'string' },
          presence: { type: 'string', enum: ['focused', 'visible', 'background', 'unknown'] },
        },
        required: ['sessionID', 'presence'],
      },
      output: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      },
    },
    warmExamples: {
      input: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionID: { type: 'string' },
          text: { type: 'string', maxLength: 4000 },
          directory: { type: 'string', maxLength: 500 },
          situation: { type: 'string', maxLength: situationLimit },
        },
        required: ['sessionID', 'text'],
      },
      output: {
        type: 'object',
        additionalProperties: false,
        properties: { ready: { type: 'boolean' } },
        required: ['ready'],
      },
    },
    suggest: { input, output, errors },
    refine: {
      input: {
        ...input,
        properties: { ...input.properties, cachedSuggestion: { type: 'boolean' } },
      },
      output,
      errors,
    },
  },
})

export const ProviderGeneration = (providerID: string) =>
  Rpc.define({
    id: `josxa.generate.${providerID}`,
    events: {
      delta: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            streamID: { type: 'string' },
            delta: { type: 'string' },
          },
          required: ['streamID', 'delta'],
        },
      },
    },
    methods: {
      text: {
        input: {
          type: 'object',
          properties: {
            model: {
              type: 'object',
              properties: { id: { type: 'string' }, variant: { type: 'string' } },
              required: ['id'],
            },
            prompt: { type: 'string' },
            maxTokens: { type: 'number' },
            streamID: { type: 'string' },
          },
          required: ['model', 'prompt'],
        },
        output: {
          type: 'object',
          properties: { text: { type: 'string' }, error: { type: 'string' } },
          required: ['text'],
        },
      },
      textWithSystem: {
        input: {
          type: 'object',
          properties: {
            model: {
              type: 'object',
              properties: { id: { type: 'string' }, variant: { type: 'string' } },
              required: ['id'],
            },
            system: { type: 'string' },
            prompt: { type: 'string' },
            maxTokens: { type: 'number' },
            streamID: { type: 'string' },
          },
          required: ['model', 'system', 'prompt'],
        },
        output: {
          type: 'object',
          properties: { text: { type: 'string' }, error: { type: 'string' } },
          required: ['text'],
        },
      },
      textWithCache: {
        input: {
          type: 'object',
          properties: {
            model: {
              type: 'object',
              properties: { id: { type: 'string' }, variant: { type: 'string' } },
              required: ['id'],
            },
            system: { type: 'string' },
            cachedContext: { type: 'string' },
            prompt: { type: 'string' },
            maxTokens: { type: 'number' },
            streamID: { type: 'string' },
          },
          required: ['model', 'system', 'cachedContext', 'prompt'],
        },
        output: {
          type: 'object',
          properties: { text: { type: 'string' }, error: { type: 'string' } },
          required: ['text'],
        },
      },
    },
  })
