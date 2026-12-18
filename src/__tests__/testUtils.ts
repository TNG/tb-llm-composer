import { vi } from "vitest";
import type { LlmPluginAction } from "../llmButtonClickHandling";
import {
  type LlmApiRequestMessage,
  type LlmChoice,
  LlmRoles,
  type LlmTextCompletionResponse,
  type TgiErrorResponse,
} from "../llmConnection";
import { DEFAULT_OPTIONS, type LlmParameters, type Options } from "../optionsParams";

import ComposeDetails = browser.compose.ComposeDetails;
import _CreateCreateProperties = browser.menus._CreateCreateProperties;

const MOCK_IDENTITY_ID = "MOCK_IDENTITY_ID";
export const MOCK_TAB_DETAILS: browser.compose.ComposeDetails = { identityId: MOCK_IDENTITY_ID };
export const MOCK_USER_NAME = "MOCK_USER_NAME";

interface mockBrowserArgs {
  options?: Partial<Options>;
  params?: Partial<LlmParameters>;
  plainTextBody?: string;
  body?: string; // Add body property for HTML content
  isPlainText?: boolean;
  composeDetailsType?: ComposeDetails["type"];
  signature?: string;
  subject?: string;
  /** Further identities (e.g. of other accounts) returned by identities.list(). */
  otherIdentities?: Partial<browser.identities.MailIdentity>[];
}

const localStore: { [key: string]: unknown } = {};
export let mockBrowserMenus: string[] = [];

const allShortcuts: { name: LlmPluginAction; shortcut: string }[] = [
  {
    name: "compose",
    shortcut: "Ctrl+Alt+L",
  },
  {
    name: "summarize",
    shortcut: "Ctrl+Alt+K",
  },
  {
    name: "cancel",
    shortcut: "Ctrl+Alt+C",
  },
];

export function mockBrowser(args: mockBrowserArgs) {
  mockBrowserMenus = [];
  // noinspection JSUnusedGlobalSymbols
  global.browser = {
    runtime: {
      getManifest: () => ({
        compose_action: {
          default_title: "To LLM (dev)",
          type: "menu",
          default_icon: {
            "64": "icons/icon-64px.png",
          },
        },
      }),
      lastError: undefined,
    },
    storage: {
      sync: {
        get: vi.fn().mockReturnValue(
          args.params || args.options
            ? {
                options: {
                  ...DEFAULT_OPTIONS,
                  ...args.options,
                  params: {
                    ...DEFAULT_OPTIONS.params,
                    ...args.options?.params,
                    ...args.params,
                  },
                },
              }
            : {},
        ),
        set: vi.fn(),
      },
      local: {
        get: async (key?: string) => (key === undefined ? { ...localStore } : { [key]: localStore[key] }),
        set: async (items: { [key: string]: unknown }) => {
          for (const [k, v] of Object.entries(items)) {
            localStore[k] = v;
          }
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            delete localStore[k];
          }
        },
      },
    },
    identities: {
      get: vi.fn(
        async (id: string) =>
          args.otherIdentities?.find((identity) => identity.id === id) ?? {
            id: MOCK_IDENTITY_ID,
            name: MOCK_USER_NAME,
            signature: args.signature,
          },
      ),
      list: vi
        .fn()
        .mockResolvedValue([
          { id: MOCK_IDENTITY_ID, name: MOCK_USER_NAME, signature: args.signature },
          ...(args.otherIdentities ?? []),
        ]),
    },
    compose: {
      getComposeDetails: vi.fn().mockResolvedValue({
        identityId: MOCK_IDENTITY_ID,
        isPlainText: args.isPlainText !== false,
        plainTextBody: args.plainTextBody || undefined,
        body: args.body || undefined, // Add body property for HTML content
        type: args.composeDetailsType,
        subject: args.subject,
      }),
      setComposeDetails: vi.fn(),
    },
    composeAction: {
      disable: vi.fn(),
      setIcon: vi.fn(),
      enable: vi.fn(),
      setTitle: vi.fn(),
    },
    notifications: {
      create: vi.fn(),
    },
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true),
    },
    menus: {
      removeAll: async () => {
        mockBrowserMenus = [];
      },
      remove: async (id: string) => {
        mockBrowserMenus = mockBrowserMenus.filter((entry) => entry !== id);
      },
      create: mockMenuCreate,
    },
    commands: {
      getAll: async () => allShortcuts,
    },
    // Minimal stubs required by the global browser type in tests.
    _manifest: {},
    accounts: {
      list: vi.fn().mockResolvedValue([]),
    },
    folders: {},
    messages: {
      query: vi.fn().mockResolvedValue({ messages: [] }),
      getFull: vi.fn(),
    },
    tabs: {
      onCreated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
        hasListener: vi.fn(),
      },
    },
  } as unknown as typeof browser;
}

function mockMenuCreate(createProperties: _CreateCreateProperties, callback?: () => void) {
  console.log(`MENU: Called mocked menus.create function for '${createProperties.title}'. Executing callback...`);
  createProperties.id && mockBrowserMenus.push(createProperties.id);
  callback?.();
  return `mocked-menu-id-${createProperties.title}`;
}

interface mockBrowserAndFetchArgs extends mockBrowserArgs {
  responseBody: LlmTextCompletionResponse | TgiErrorResponse | "NOT_OK_RESPONSE";
}

export function mockBrowserAndFetch(args: mockBrowserAndFetchArgs): void {
  mockBrowser(args);

  if (args.responseBody === "NOT_OK_RESPONSE") {
    const errorResponse: Partial<Response> = {
      ok: false,
      text: async () => "Error response from LLM API",
    };
    global.fetch = vi.fn().mockResolvedValue(errorResponse);

    return;
  }

  const fetchResponse: Partial<Response> = {
    ok: true,
    json: vi.fn().mockResolvedValue(args.responseBody),
  };
  global.fetch = vi.fn().mockResolvedValue(fetchResponse);
}

export function getMockResponseBody(firstChoiceContent?: string): LlmTextCompletionResponse {
  const firstChoice: LlmChoice = getMockLLMChoice(firstChoiceContent || "Test response", LlmRoles.SYSTEM);
  return {
    status: 1,
    id: "1",
    created: 1,
    model: "test_model",
    choices: [firstChoice],
    finish_reason: "stop_sequence",
  };
}

function getMockLLMChoice(content: string, role: LlmRoles): LlmChoice {
  return {
    message: { content, role },
    finish_reason: "stop_sequence",
    index: 0,
    logprobs: [0],
    prefill: [""],
  };
}

export function getExpectedRequestContent(
  messages: Array<LlmApiRequestMessage>,
  signal: AbortSignal,
  api_token?: string,
  params: Partial<LlmParameters> = {},
): unknown {
  const expectedRequestBody = {
    messages,
    ...DEFAULT_OPTIONS.params,
    ...params,
  };

  const headers: { [key: string]: string } = {
    "Content-Type": "application/json",
  };
  if (api_token) {
    headers.Authorization = `Bearer ${api_token}`;
  }

  return {
    body: JSON.stringify(expectedRequestBody),
    signal,
    headers,
    method: "POST",
  };
}

export async function waitFor(
  expectation: () => void | Promise<void>,
  options: { timeout?: number; interval?: number } = {},
): Promise<void> {
  const { timeout = 1000, interval = 50 } = options;
  const startTime = Date.now();
  let expectationSuccessful = false;
  while (!expectationSuccessful) {
    if (Date.now() - startTime >= timeout) {
      throw new Error("Timed out waiting for composer to update");
    }
    try {
      await expectation();
      expectationSuccessful = true;
    } catch (e) {
      console.warn("Expectation not met (yet)", e);
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
}

/** A minimal in-memory storage area with the browser.storage get/set/remove semantics. */
export function memoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    }),
  };
}
