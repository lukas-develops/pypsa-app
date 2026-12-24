/**
 * How a single turn renders each part kind. The chip's own status logic lives
 * in RunChip.test; here we only assert the parts reach the right renderer.
 */
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ComponentProps } from "react"
import type { ChangeCardPart, MessagePart, ReportResponse } from "@/lib/api/types"
import { useLayoutStore } from "@/workspace"
import { useDialogStore } from "@/lib/stores/dialogs"
import {
  LIST_META,
  RUN,
  renderApp,
  stubClipboard,
  stubFetch,
  type FetchStub,
  type RenderAppOptions,
} from "@/test/query-harness"
import { ChatMessage } from "./ChatMessage"
import type { TurnView } from "./turn"

// A chart part renders through ChatChart, which mounts an
// EChart. Stand in for the real module the same way EChart.test.tsx does,
// since jsdom cannot render one.
vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    dispatchAction: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    getDom: vi.fn(),
  })),
}))

const RUN_ID = "33333333-3333-3333-3333-333333333333"
const CHANGE: ChangeCardPart = {
  type: "change-card",
  files: [
    { path: "config/config.yaml", status: "modified", additions: 3, deletions: 1 },
    { path: "scripts/build.py", status: "added", additions: 12, deletions: 0 },
  ],
  from_tree: "aaa",
  to_tree: "bbb",
  restorable: true,
  undoable: true,
  opened: [],
  switched: 0,
  runs: [],
  reports: [],
  study_steps: [],
  live: false,
}

function assistantTurn(parts: MessagePart[]): TurnView {
  return { id: "m1", sessionId: "s1", role: "assistant", parts, status: "complete" }
}

let http: FetchStub

function renderTurn(view: TurnView, opts: RenderAppOptions = {}) {
  return renderApp(<ChatMessage view={view} />, {
    stub: http,
    ...opts,
  })
}

/** The turn as the session's last reply, with the actions the pane offers it. */
function renderLast(
  view: Partial<TurnView>,
  props: Partial<ComponentProps<typeof ChatMessage>> = {},
  opts: RenderAppOptions = {},
) {
  return renderApp(<ChatMessage view={{ ...assistantTurn([]), ...view }} isLast {...props} />, {
    stub: http,
    ...opts,
  })
}

function eventTurn(parts: MessagePart[]): TurnView {
  return { id: "e2", sessionId: "s1", role: "event", status: "complete", parts }
}

let restoreClipboard: (() => void) | undefined

beforeEach(() => {
  http = stubFetch()
  useLayoutStore.setState({ projects: {}, activeProjectId: "p1" })
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreClipboard?.()
  restoreClipboard = undefined
})

describe("ChatMessage parts", () => {
  it("renders no bubble for a user row with no text", () => {
    const { container } = renderTurn({
      id: "u1",
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "" }],
      status: "complete",
    })
    expect(container.querySelector('[data-slot="ai-message"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="ai-message-content"]')).toBeNull()
  })

  it("renders nothing for an unknown part type", () => {
    renderTurn(assistantTurn([{ type: "mystery" } as unknown as MessagePart]))

    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("renders a layout part as its lines", () => {
    renderTurn(
      assistantTurn([
        {
          type: "layout",
          layout: { type: "pane", tabs: [], active: 0 },
          adds: [],
          lines: ["Opened the run beside the map", "Moved the report below"],
        } as MessagePart,
      ]),
    )

    expect(screen.getByText("Opened the run beside the map")).toBeInTheDocument()
    expect(screen.getByText("Moved the report below")).toBeInTheDocument()
  })

  it("renders a change-card part with file rows and no link", () => {
    renderTurn(assistantTurn([CHANGE]))

    expect(screen.getByText("config/config.yaml")).toBeInTheDocument()
    expect(screen.getByText("scripts/build.py")).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("renders the compaction marker after the text and the change card", () => {
    renderTurn(
      assistantTurn([{ type: "compaction" }, { type: "text", text: "All done here" }, CHANGE]),
    )

    const marker = screen.getByText("Context compacted")
    expect(screen.getByText(/now works from a summary of the conversation/)).toBeInTheDocument()
    for (const before of [
      screen.getByText("All done here"),
      screen.getByText("config/config.yaml"),
    ]) {
      expect(before.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it("renders no compaction marker without the part", () => {
    renderTurn(assistantTurn([{ type: "text", text: "Plain reply" }]))
    expect(screen.queryByText("Context compacted")).not.toBeInTheDocument()
  })
})

describe("reply logo", () => {
  const streamingTurn: TurnView = { ...assistantTurn([]), status: "streaming" }

  it("shows the logo for a streaming reply with only tool calls, and none once it completes", () => {
    const calls: MessagePart[] = [
      { type: "tool-call", id: "t1", name: "read_network", args: {}, summary: "" },
    ]
    const { unmount } = renderTurn({ ...streamingTurn, parts: calls })
    expect(screen.getByRole("status", { name: "Thinking" })).toBeInTheDocument()
    unmount()

    renderTurn(assistantTurn([...calls, { type: "text", text: "Done." }]))
    expect(document.querySelector('[data-slot="thinking-logo"]')).toBeNull()
    expect(document.querySelector('[data-slot="logo-bars"]')).toBeNull()
  })
})

describe("event-role message", () => {
  const eventTurn: TurnView = {
    id: "e1",
    sessionId: "s1",
    role: "event",
    status: "complete",
    parts: [
      {
        type: "text",
        text: "Run pypsa-eur finished with status FAILED (exit code 127).\nImported networks: none\n\nRecent logs:\nboom: traceback line",
      },
      { type: "run-ref", run_id: RUN_ID, name: "cfg.yaml" },
    ],
  }

  it("shows no text line at all when a run-ref is present, only the chip", async () => {
    const fetch = http
    fetch.route("/api/v1/runs/", { data: [], meta: LIST_META })
    fetch.route(`/api/v1/runs/${RUN_ID}`, { ...RUN, id: RUN_ID, status: "FAILED" })
    renderTurn(eventTurn)

    expect(screen.queryByText(/finished with status FAILED/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Recent logs/)).not.toBeInTheDocument()
    expect(screen.queryByText(/boom: traceback/)).not.toBeInTheDocument()
    expect(await screen.findByRole("link", { name: /cfg\.yaml/ })).toBeInTheDocument()
  })

  it("does not render as a user or assistant message bubble", () => {
    http.route("/api/v1/runs/", { data: [], meta: LIST_META })
    http.route(`/api/v1/runs/${RUN_ID}`, { ...RUN, id: RUN_ID, status: "FAILED" })
    const { container } = renderTurn(eventTurn)
    expect(container.querySelector('[data-from="user"]')).toBeNull()
    expect(container.querySelector('[data-slot="ai-message"]')).toBeNull()
  })
})

describe("event text line with no ref part", () => {
  it("still renders the first line when nothing else covers it", () => {
    renderTurn(
      eventTurn([{ type: "text", text: "Plain status update\nmore detail" } as MessagePart]),
    )

    expect(screen.getByText("Plain status update")).toBeInTheDocument()
  })
})

describe("clone-ref chip", () => {
  const PROJECT_ID = "55555555-5555-5555-5555-555555555555"

  it("renders Failed, the duration and the error detail for a failed clone", () => {
    renderTurn(
      eventTurn([
        {
          type: "clone-ref",
          project_id: PROJECT_ID,
          name: "Sync catalog",
          status: "failed",
          error: "boom",
          started_at: "2026-01-01T00:00:00",
          finished_at: "2026-01-01T00:05:00",
        } as MessagePart,
      ]),
    )

    expect(screen.getByText("Sync catalog")).toBeInTheDocument()
    expect(screen.getByText("Failed", { selector: "span" })).toBeInTheDocument()
    expect(screen.getByText("5m")).toBeInTheDocument()
    expect(screen.getByText("boom")).toBeInTheDocument()
    expect(screen.getByRole("link")).toHaveAttribute("href", `/projects/${PROJECT_ID}`)
  })
})

describe("tool entries", () => {
  const call = (over: Record<string, unknown>): MessagePart =>
    ({ type: "tool-call", summary: "ok", args: {}, ...over }) as MessagePart

  it("folds the calls away until the group and one of its calls are opened", async () => {
    const user = userEvent.setup()
    const { container } = renderTurn(
      assistantTurn([
        { type: "text", text: "Two networks." },
        call({ id: "t1", name: "list_networks", args: { limit: 5 }, summary: "3 networks" }),
        call({ id: "t2", name: "get_statistics", args: { metric: "capacity" }, summary: "12 GW" }),
      ]),
    )
    const group = screen.getByRole("button", { name: /Tools used \(2\)/ })
    expect(screen.queryByText("list_networks")).toBeNull()

    await user.click(group)
    expect(screen.getByText("list_networks")).toBeInTheDocument()
    expect(container.querySelectorAll('[data-slot="ai-task-item"]')).toHaveLength(2)
    expect(screen.queryByText(/"metric"/)).toBeNull()

    await user.click(screen.getByText("get_statistics"))
    expect(screen.getByText(/"metric": "capacity"/)).toBeInTheDocument()
    expect(screen.getByText("12 GW")).toBeInTheDocument()
    expect(screen.queryByText(/"limit": 5/)).toBeNull()
  })

  it.each([
    ["complete", "done"],
    ["cancelled", "incomplete"],
  ] as const)("marks a call without a summary on a %s turn as %s", async (status, state) => {
    const { container } = renderTurn({
      ...assistantTurn([call({ id: "t1", name: "write_report", summary: "" })]),
      status,
    })
    await userEvent.click(screen.getByRole("button", { name: /Tools used \(1\)/ }))
    const entry = container.querySelector('[data-slot="ai-tool-entry"] [data-state]')
    expect(entry).toHaveAttribute("data-state", state)
  })

  const nested = [
    call({ id: "p1", name: "delegate", summary: "done" }),
    call({ id: "c1", name: "read_file", agent: "diagnostician", parent_id: "p1" }),
    call({ id: "c2", name: "run_shell", agent: "diagnostician", parent_id: "p1" }),
  ]

  async function expectNested(view: TurnView) {
    const user = userEvent.setup()
    const { container } = renderTurn(view)
    // Parent plus two children.
    await user.click(screen.getByRole("button", { name: /Tools used \(3\)/ }))
    const group = container.querySelector('[data-slot="ai-tool-children"]')!
    expect(group).not.toBeNull()
    expect(group).toHaveTextContent("read_file")
    expect(group).toHaveTextContent("run_shell")
    expect(group.textContent?.match(/diagnostician/g)).toHaveLength(2)
    // The parent sits outside the nested group, the children inside it.
    expect(group).not.toHaveTextContent("delegate")
    const entries = container.querySelectorAll('[data-slot="ai-tool-entry"]')
    expect(entries).toHaveLength(3)
    expect(entries[0]).toHaveTextContent("delegate")
    expect(entries[0]).not.toHaveTextContent("diagnostician")
  }

  it("nests tagged children under their parent from persisted parts", async () => {
    await expectNested(assistantTurn(nested))
  })

  it("nests tagged children under their parent from a live streaming view", async () => {
    await expectNested({
      id: "live",
      sessionId: "s1",
      role: "assistant",
      status: "streaming",
      parts: nested.map((p) => ({ ...p, summary: "" }) as MessagePart),
    })
  })

  it("keeps a call whose parent is missing at the top level", async () => {
    const user = userEvent.setup()
    const { container } = renderTurn(
      assistantTurn([
        call({ id: "c9", name: "read_file", agent: "diagnostician", parent_id: "gone" }),
      ]),
    )
    await user.click(screen.getByRole("button", { name: /Tools used \(1\)/ }))
    expect(container.querySelector('[data-slot="ai-tool-children"]')).toBeNull()
    expect(screen.getByText("diagnostician")).toBeInTheDocument()
  })
})

describe("inline reference chips in text", () => {
  const NETWORK_PATH = "results/networks/base.record"
  const REPORT_ID = "66666666-6666-6666-6666-666666666666"

  const REPORT: ReportResponse = {
    id: REPORT_ID,
    name: "Overview",
    slug: "overview",
    project_id: "p1",
    effective_role: "editor",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    markdown: "# Title",
  }

  it("renders a :run directive inline as a link named by its configfile", async () => {
    const fetch = http
    fetch.route(`/api/v1/runs/${RUN_ID}`, {
      ...RUN,
      id: RUN_ID,
      project_id: "p1",
      status: "COMPLETED",
      configfile: "config/test/config.validator.yaml",
    })
    renderTurn(assistantTurn([{ type: "text", text: `Starting :run{id="${RUN_ID}"} now.` }]))

    expect(screen.getByText(/Starting/)).toBeInTheDocument()
    const link = await screen.findByRole("link", { name: /config\/test\/config\.validator\.yaml/ })
    expect(link).toHaveAttribute("href", `/projects/p1/runs/${RUN_ID}`)
    expect(screen.getByText(/now\./)).toBeInTheDocument()
  })

  it("renders :network and :report directives inline with their names", async () => {
    const fetch = http
    fetch.route("/api/v1/projects/p1/networks", {
      data: [{ path: NETWORK_PATH, name: "Base network", state: "ready", origin: "workflow" }],
    })
    fetch.route(`/api/v1/reports/${REPORT_ID}`, REPORT)
    renderTurn(
      assistantTurn([
        {
          type: "text",
          text: `See :network{id="${NETWORK_PATH}"} and :report{id="${REPORT_ID}"}.`,
        },
      ]),
    )

    expect(await screen.findByText("Base network")).toBeInTheDocument()
    expect(await screen.findByText("Overview")).toBeInTheDocument()
  })

  it("renders a chart-ref part as a card linking to the figure", () => {
    renderTurn(
      assistantTurn([
        {
          type: "chart-ref",
          project_id: "p1",
          address: {
            surface: "network:results/networks/base.record",
            section: "results",
            item: "e1",
          },
          title: "Capacity",
          gist: "What is built",
        },
      ]),
    )
    const link = screen.getByRole("link", { name: /Capacity/ })
    expect(link).toHaveTextContent("What is built")
    expect(link).toHaveTextContent("Open in Results")
  })

  it("renders a report-ref part as a single report chip", async () => {
    const fetch = http
    fetch.route(`/api/v1/reports/${REPORT_ID}`, REPORT)
    renderTurn(assistantTurn([{ type: "report-ref", report_id: REPORT_ID, name: "Overview" }]))

    expect(await screen.findByText("Overview")).toBeInTheDocument()
    expect(screen.getAllByText("Overview")).toHaveLength(1)
  })

  it("leaves an unknown-kind directive and an id-less run directive as literal text", () => {
    renderTurn(
      assistantTurn([{ type: "text", text: 'Task :task{id="x"} and empty :run{} stay literal.' }]),
    )

    expect(screen.getByText(/:task\{id="x"\}/)).toBeInTheDocument()
    expect(screen.getByText(/:run\{\}/)).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("renders an unresolved run id as not-found text inline", async () => {
    const badId = "deadbeef-0000-0000-0000-000000000000"
    const fetch = http
    fetch.route(`/api/v1/runs/${badId}`, { detail: "not found" }, 404)
    renderTurn(assistantTurn([{ type: "text", text: `See :run{id="${badId}"} for details.` }]))

    expect(await screen.findByText("Run deadbeef not found")).toBeInTheDocument()
  })

  it("hides a trailing half-written :run directive while streaming", () => {
    renderTurn({
      id: "m1",
      sessionId: "s1",
      role: "assistant",
      status: "streaming",
      parts: [{ type: "text", text: 'Starting the run :run{id="ab' } as MessagePart],
    })

    expect(screen.getByText(/Starting the run/)).toBeInTheDocument()
    expect(screen.queryByText(/:run/)).not.toBeInTheDocument()
    // Text on screen ends the thinking logo.
    expect(screen.queryByRole("status", { name: "Thinking" })).toBeNull()
  })

  it("shows the same trailing fragment literally once the turn is complete", () => {
    renderTurn({
      id: "m1",
      sessionId: "s1",
      role: "assistant",
      status: "complete",
      parts: [{ type: "text", text: 'Starting the run :run{id="ab' } as MessagePart],
    })

    expect(screen.getByText(/:run\{id="ab/)).toBeInTheDocument()
  })

  it("renders a code span holding exactly one directive as a chip", async () => {
    const fetch = http
    fetch.route(`/api/v1/runs/${RUN_ID}`, {
      ...RUN,
      id: RUN_ID,
      project_id: "p1",
      status: "COMPLETED",
      configfile: "config/test/config.validator.yaml",
    })
    renderTurn(assistantTurn([{ type: "text", text: `Run \`:run{id="${RUN_ID}"}\` finished.` }]))

    const link = await screen.findByRole("link", { name: /config\/test\/config\.validator\.yaml/ })
    expect(link).toHaveAttribute("href", `/projects/p1/runs/${RUN_ID}`)
    expect(screen.queryByText(/:run\{/)).not.toBeInTheDocument()
  })

  it("leaves a directive inside a mixed-content code span literal", () => {
    const span = `:run{id="${RUN_ID}"} in a sentence`
    renderTurn(assistantTurn([{ type: "text", text: `Use \`${span}\` in code.` }]))

    expect(screen.getByText(span, { selector: "code" })).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("leaves a directive inside a fenced block literal", () => {
    renderTurn(
      assistantTurn([{ type: "text", text: `Example:\n\n\`\`\`\n:run{id="${RUN_ID}"}\n\`\`\`\n` }]),
    )

    expect(screen.getByText(/:run\{id=/, { selector: "code, code *" })).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("leaves a code span with an id-less or a second directive literal", () => {
    const pair = `:run{id="${RUN_ID}"}:run{id="${RUN_ID}"}`
    renderTurn(assistantTurn([{ type: "text", text: `Try \`:run{}\` or \`${pair}\`.` }]))

    expect(screen.getByText(":run{}", { selector: "code" })).toBeInTheDocument()
    expect(screen.getByText(pair, { selector: "code" })).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })
})

describe("markdown in text", () => {
  it("renders a table, and a fence with its language and copy but no download", async () => {
    const text =
      "| Carrier | GW |\n| --- | --- |\n| solar | 12 |\n\n```python\nn.statistics()\n```\n"
    renderTurn(assistantTurn([{ type: "text", text }]))

    expect(await screen.findByRole("table")).toHaveTextContent("solar")
    const code = await screen.findByText(/n\.statistics\(\)/)
    expect(code.closest("pre")).not.toBeNull()
    const header = screen.getByText("python")
    expect(header.closest('[data-streamdown="code-block-header"]')).not.toBeNull()
    await waitFor(() =>
      expect(document.querySelector('[data-streamdown="code-block-copy-button"]')).not.toBeNull(),
    )
    expect(document.querySelector('[data-streamdown="code-block-download-button"]')).toBeNull()
  })
})

describe("turn actions", () => {
  it("renders no footer at all for an otherwise-empty complete turn", async () => {
    renderTurn(assistantTurn([]))

    await waitFor(() => expect(screen.queryByRole("button")).not.toBeInTheDocument())
    expect(document.querySelector('[data-slot="ai-turn-actions"]')).toBeNull()
  })

  it("stacks an older turn's revealed actions under the next turn", async () => {
    renderTurn(assistantTurn([{ type: "text", text: "The answer" }]))

    await screen.findByText("The answer")
    const row = document.querySelector('[data-slot="ai-turn-actions"]')
    expect(row).toHaveClass("absolute")
    expect(row?.className).not.toMatch(/(^|\s)z-/)
  })
})

describe("ChatMessage cost", () => {
  const usage = {
    input_tokens: 1200,
    output_tokens: 340,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  }
  const totals = { tokens: 48_000, cost: { amount: 1_840_000, currency: "EUR", unpriced: [] } }

  const renderCost = (extra: Partial<TurnView>, sessionTotals = totals) =>
    renderLast({ parts: [{ type: "text", text: "Hi" }], usage, ...extra }, { sessionTotals })

  it("adds the cached tokens, the turn's cost and a session line to the token tooltip", async () => {
    renderCost({ usage: { ...usage, cache_read_tokens: 900 }, cost: 120_000 })
    await userEvent.hover(await screen.findByLabelText("Token usage"))
    expect(
      await screen.findByText("1k tokens (1k in / 340 out / 900 cached) · 0.12 EUR"),
    ).toBeInTheDocument()
    expect(screen.getByText("Session: 48k tokens · 1.84 EUR")).toBeInTheDocument()
  })

  it("drops the cost parts that are null or zero", async () => {
    renderCost(
      { cost: null },
      { tokens: 48_000, cost: { amount: 0, currency: "EUR", unpriced: [] } },
    )
    await userEvent.hover(await screen.findByLabelText("Token usage"))
    expect(await screen.findByText("1k tokens (1k in / 340 out)")).toBeInTheDocument()
    expect(screen.getByText("Session: 48k tokens")).toBeInTheDocument()
  })

  it("leaves the session line out while the session has counted nothing", async () => {
    renderCost({}, { tokens: 0, cost: { amount: 0, currency: "EUR", unpriced: [] } })
    await userEvent.hover(await screen.findByLabelText("Token usage"))
    expect(await screen.findByText("1k tokens (1k in / 340 out)")).toBeInTheDocument()
    expect(screen.queryByText(/^Session:/)).toBeNull()
  })

  it("has no token tooltip on a turn without recorded usage", () => {
    renderCost({ usage: null })
    expect(screen.getByText("Hi")).toBeInTheDocument()
    expect(screen.queryByLabelText("Token usage")).toBeNull()
  })
})

describe("ChatMessage budget refusal", () => {
  const refused: TurnView = {
    id: "m1",
    sessionId: "s1",
    role: "assistant",
    parts: [],
    status: "error",
    error: "Your credit is used up.",
    budgetRefusal: true,
  }

  it("shows the message and View usage instead of Retry", async () => {
    useDialogStore.setState({ open: null })
    renderApp(<ChatMessage view={refused} isLast canRegenerate onRegenerate={vi.fn()} />, {
      stub: http,
    })
    expect(await screen.findByText("Your credit is used up.")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "View usage" }))
    expect(useDialogStore.getState().open).toEqual({ kind: "settings", section: "usage" })
  })
})

describe("ChatMessage on a turn that ended without an answer", () => {
  it.each([
    ["error", "Something went wrong"],
    ["interrupted", "Interrupted by a server restart"],
    ["cancelled", "Stopped"],
  ] as const)(
    "says a reply ended %s, and retries it where the pane allows",
    async (status, line) => {
      const onRegenerate = vi.fn()
      const view = { parts: [{ type: "text" as const, text: "Half an answer" }], status }
      const frozen = renderLast(view, { onRegenerate })
      expect(screen.getByText("Half an answer")).toBeInTheDocument()
      expect(screen.getByText(line)).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
      frozen.unmount()

      renderLast(view, { onRegenerate, canRegenerate: true })
      await userEvent.click(screen.getByRole("button", { name: "Retry" }))
      expect(onRegenerate).toHaveBeenCalledExactlyOnceWith("m1")
    },
  )

  const REFUSAL = "status_code: 404, model_name: gpt-x"
  const refused = { status: "error", error: REFUSAL, configError: true } as const

  it("links an admin from a refused model to its settings, as a button", async () => {
    renderLast(refused, {}, { auth: { version: { model_management: "admin_page" } } })
    const link = await screen.findByRole("link", { name: "Check model settings" })
    expect(link).toHaveAttribute("href", "/admin/models")
    expect(link).toHaveClass("border")
    expect(link).not.toHaveClass("underline")
    expect(screen.getByText(REFUSAL)).toBeInTheDocument()
  })

  it("tells anyone else to ask an admin about a refused model", () => {
    renderLast(refused)
    expect(screen.getByText(REFUSAL)).toBeInTheDocument()
    expect(
      screen.getByText("Ask an admin to check the assistant's model settings"),
    ).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Check model settings" })).toBeNull()
  })
})

describe("ChatMessage copy", () => {
  it.each(["complete", "cancelled"] as const)("copies the text of a %s turn", async (status) => {
    const { writeText, restore } = stubClipboard()
    restoreClipboard = restore
    renderLast({ parts: [{ type: "text", text: "Two networks." }], status })
    await userEvent.click(screen.getByRole("button", { name: "Copy" }))
    expect(writeText).toHaveBeenCalledWith("Two networks.")
  })

  it("offers no copy on a stopped turn that only ran tools, but says when it landed", () => {
    renderLast({
      parts: [{ type: "tool-call", id: "t1", name: "write_report", args: {}, summary: "" }],
      status: "cancelled",
      createdAt: "2026-08-17T09:30:00Z",
    })
    expect(screen.getByText(/17 Aug/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /copy/i })).toBeNull()
  })
})

describe("ChatMessage undo", () => {
  const undo = () => screen.queryByRole("button", { name: "Undo turn" })

  it.each(["complete", "cancelled", "error", "interrupted"] as const)(
    "offers Undo turn on a last reply that ended %s",
    (status) => {
      renderLast({ parts: [CHANGE], status })
      expect(undo()).toBeInTheDocument()
    },
  )

  it("offers no undo on an older reply or one still streaming", () => {
    const older = renderTurn(assistantTurn([CHANGE]))
    expect(undo()).toBeNull()
    older.unmount()
    renderLast({ parts: [CHANGE], status: "streaming" })
    expect(undo()).toBeNull()
  })
})

it("is memoized, which ChatPane's render cost rests on", () => {
  expect(ChatMessage.$$typeof).toBe(Symbol.for("react.memo"))
})

describe("ChatMessage timestamp", () => {
  let savedTz: string | undefined

  beforeEach(() => {
    savedTz = process.env.TZ
    process.env.TZ = "Europe/Berlin"
  })

  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ
    else process.env.TZ = savedTz
  })

  it("shows a zone-less server time in the viewer's local time", async () => {
    renderTurn({
      ...assistantTurn([{ type: "text", text: "Hi" }]),
      createdAt: "2025-12-07T10:41:00",
    })
    const stamp = await screen.findByText("7 Dec, 11:41")
    await userEvent.hover(stamp)
    expect(await screen.findByText("7 Dec 2025, 11:41")).toBeInTheDocument()
  })
})
