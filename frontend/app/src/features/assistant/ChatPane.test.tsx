/** ChatPane over a routed session and its stream: thread, scrolling, turn states, versions and undo. */
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChangeCardPart } from "@/lib/api/types"
import { PROJECT, RUN, type RecordedRequest } from "@/test/query-harness"
import { ScriptedEventSource, settledFrame } from "@/test/scripted-event-source"
import { refOf, useLayoutStore, type TabDescriptor } from "@/workspace"
import { TURNS_KEY } from "@/workspace/assistant-layout/controller"
import {
  MESSAGES_PATH,
  type TestMessage,
  assistantMessage,
  http,
  installChatPaneLifecycle,
  isSend,
  runMonitor,
  settled,
  setup,
  source,
  streamingMessage,
  userMessage,
} from "./chat-pane.test.fixtures"

installChatPaneLifecycle()

describe("ChatPane", () => {
  it("shows every exchange of a multi-turn thread in full, with no collapse control", async () => {
    const reply = (id: string, text: string) =>
      assistantMessage({ id, parts: { version: 1, parts: [{ type: "text", text }] } })
    setup({
      messages: [
        userMessage("First question", { id: "u1" }),
        reply("a1", "First answer\n\nFirst detail"),
        userMessage("Second question", { id: "u2" }),
        reply("a2", "Second answer"),
      ],
    })

    expect(await screen.findByText("Second answer")).toBeTruthy()
    for (const text of ["First question", "First answer", "First detail", "Second question"]) {
      expect(screen.getByText(text)).toBeTruthy()
    }
    // The user's own words sit in a bubble.
    expect(screen.getByText("First question")).toHaveClass("bg-muted")
    expect(screen.queryByRole("button", { name: /collapse|expand/i })).toBeNull()
    expect(screen.queryByRole("button", { expanded: false })).toBeNull()
  })

  it("shows an empty session as the log over an unfocused composer, with no hero", async () => {
    setup({ messages: [] })

    expect(await screen.findByPlaceholderText(/ask/i)).not.toHaveFocus()
    expect(screen.getByRole("log")).toBeTruthy()
    expect(screen.queryByRole("heading")).toBeNull()
  })

  it("renders the monitor card from the view's monitors, and drops it on a monitors frame", async () => {
    setup({
      view: { monitors: [runMonitor()] },
      runs: [{ ...RUN, id: "run-1", status: "RUNNING", configfile: "cfg.yaml" }],
    })

    await screen.findByText("cfg.yaml")
    await settled()
    act(() => source().emit({ event: "monitors", monitors: [] }))

    await waitFor(() => expect(screen.queryByText("cfg.yaml")).toBeNull())
  })

  it("fetches the study panel only when the view says the session is in a study", async () => {
    http.route("/api/v1/agent/sessions/s1/study", { study: null })
    setup({ view: { study: false } })

    await screen.findByPlaceholderText(/ask/i)
    await settled()

    expect(http.requests.some((r) => r.path.endsWith("/sessions/s1/study"))).toBe(false)
  })

  it("shows the study review and monitor cards at the end of the conversation's scroller", async () => {
    http.route("/api/v1/agent/sessions/s1/study", {
      study: {
        id: "st1",
        stage: "pre-bundle",
        specs: {},
        bundle: {},
        review_current: true,
        review: {
          outcome: "reviewed",
          plain_summary: "One change cannot take effect.",
          dry_run_ok: true,
          dry_run_tail: "",
          findings: [],
        },
      },
    })
    setup({
      view: { study: true, monitors: [runMonitor()] },
      runs: [{ ...RUN, id: "run-1", status: "RUNNING", configfile: "cfg.yaml" }],
    })

    const review = await screen.findByText("One change cannot take effect.")
    const monitor = await screen.findByText("cfg.yaml")
    const composer = screen.getByPlaceholderText(/ask/i)
    const before = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(before(review, monitor)).toBe(true)
    expect(before(monitor, composer)).toBe(true)
    // One scroller for the pane: the cards scroll with the conversation, outside
    // the live log so they are not announced as messages.
    const scroller = document.querySelector('[data-slot="ai-conversation"]')
    expect(scroller?.contains(review)).toBe(true)
    expect(scroller?.contains(monitor)).toBe(true)
    expect(screen.getByRole("log").contains(review)).toBe(false)
    expect(scroller?.contains(composer)).toBe(false)
  })
})

/**
 * jsdom has no layout, so the scroller's geometry is stubbed: a pane `height`
 * tall, the log ending `logEnd` below the content's top, `total` content in all.
 * The global ResizeObserver stub never fires, so a capturing one stands in.
 */
function stubConversationLayout() {
  const observers: ResizeObserverCallback[] = []
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  return (geometry: { logEnd: number; total: number; height?: number }) => {
    const { logEnd, total, height = 600 } = geometry
    const content = document.querySelector<HTMLElement>('[data-slot="ai-conversation-content"]')!
    const scroller = content.parentElement!
    const log = screen.getByRole("log")
    let scrollTop = 0
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, get: () => height },
      scrollHeight: { configurable: true, get: () => total },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = Math.max(0, Math.min(v, total - height))
          scroller.dispatchEvent(new Event("scroll"))
        },
      },
    })
    const rect = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top }) as DOMRect
    vi.spyOn(log, "getBoundingClientRect").mockImplementation(() =>
      rect(-scrollTop, logEnd - scrollTop),
    )
    vi.spyOn(content, "getBoundingClientRect").mockImplementation(() =>
      rect(-scrollTop, total - scrollTop),
    )
    act(() => {
      for (const cb of observers) {
        cb([{ contentRect: { height: total } } as ResizeObserverEntry], {} as ResizeObserver)
      }
    })
    return scroller
  }
}

describe("ChatPane following with a notices footer", () => {
  afterEach(() => vi.restoreAllMocks())

  const setupWithNotices = async () => {
    const layout = stubConversationLayout()
    setup({
      messages: [
        userMessage("Compare my networks"),
        assistantMessage({
          status: "streaming",
          parts: { version: 1, parts: [{ type: "text", text: "Two networks." }] },
        }),
      ],
      view: { monitors: [runMonitor()] },
      runs: [{ ...RUN, id: "run-1", status: "RUNNING", configfile: "cfg.yaml" }],
    })
    await screen.findByText("Two networks.")
    await screen.findByText("cfg.yaml")
    return layout
  }

  it("still follows to the very bottom when the footer fits under the reply", async () => {
    const layout = await setupWithNotices()
    const scroller = layout({ logEnd: 1350, total: 1400 })

    // The very bottom: scrollHeight - 1 - clientHeight.
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(799, 0), { timeout: 3000 })
  })

  it("keeps the end of the reply in view when the footer nearly fills the pane", async () => {
    const layout = await setupWithNotices()
    const scroller = layout({ logEnd: 800, total: 1401 })

    // The very bottom is 800, which would put the log end at the viewport's top edge.
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(200, 0), { timeout: 3000 })
  })

  it("brings the scroll-to-bottom button back to the end of the reply", async () => {
    const layout = await setupWithNotices()
    const scroller = layout({ logEnd: 800, total: 2000 })
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(200, 0), { timeout: 3000 })

    act(() => {
      scroller.scrollTop = 0
    })
    const button = await screen.findByRole("button", { name: "Scroll to bottom" })
    fireEvent.click(button)

    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(200, 0), { timeout: 3000 })
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull(),
    )
  })
})

describe("ChatPane markdown", () => {
  it("draws an image written as a workdir path from the project's workdir", async () => {
    setup({
      messages: [
        assistantMessage({
          parts: {
            version: 1,
            parts: [{ type: "text", text: "![The proposed cable](figures/cable.png)\n" }],
          },
        }),
      ],
    })

    const image = await screen.findByAltText("The proposed cable")
    expect(image.getAttribute("src")).toBe("/api/v1/projects/p1/files/figures/cable.png?as=inline")
    expect(screen.queryByText(/Image blocked/)).toBeNull()
  })
})

describe("ChatPane persisted turn states", () => {
  const REGENERATE = `${MESSAGES_PATH}/m2/regenerate`

  it("retries a failed last reply through regenerate, never re-posting the user text", async () => {
    http.route(REGENERATE, { message_id: "m3" }, 200)
    setup({
      messages: [
        userMessage("Compare my networks"),
        assistantMessage({
          status: "error",
          parts: {
            version: 1,
            parts: [{ type: "text", text: "I started to" }],
          },
        }),
      ],
    })

    expect(await screen.findByText(/something went wrong/i)).toBeTruthy()
    await userEvent.click(screen.getByRole("button", { name: /retry/i }))

    await waitFor(() =>
      expect(http.requests.some((r) => r.method === "POST" && r.path === REGENERATE)).toBe(true),
    )
    expect(http.requests.some(isSend)).toBe(false)
  })

  it("settles a streaming reply as stopped when its cancelled frame lands", async () => {
    ScriptedEventSource.script = [{ event: "text-delta", message_id: "m2", delta: "Partial" }]
    setup({ messages: [streamingMessage] })

    await screen.findByRole("button", { name: "Stop" })
    expect(await screen.findByText("Partial")).toBeTruthy()
    act(() =>
      source().emit(
        settledFrame("m2", "cancelled", {
          parts: {
            version: 1,
            parts: [{ type: "text", text: "Partial, saved" }],
          },
        }),
      ),
    )

    expect(await screen.findByText("Partial, saved")).toBeTruthy()
    expect(screen.getByText("Stopped")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
    expect(ScriptedEventSource.instances).toHaveLength(1)
  })

  it("shows the failure's own text on a reply its error frame settles", async () => {
    setup({ messages: [userMessage("hi"), streamingMessage] })
    await screen.findByRole("button", { name: "Stop" })

    act(() => {
      source().emit(
        settledFrame("m2", "error", {
          failure: { kind: "timeout", message: "Turn timed out" },
        }),
      )
    })

    expect(await screen.findByRole("button", { name: /retry/i })).toBeTruthy()
    expect(screen.getByText("Turn timed out")).toBeTruthy()
    expect(screen.queryByText(/something went wrong/i)).toBeNull()
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
  })
})

describe("ChatPane regenerate and versions", () => {
  const REGENERATE = `${MESSAGES_PATH}/a2/regenerate`
  const ACTIVE = `${MESSAGES_PATH}/a2/active-version`
  const reply = (id: string, text: string, over: Partial<TestMessage> = {}) =>
    assistantMessage({
      id,
      parts: { version: 1, parts: [{ type: "text", text }] },
      ...over,
    })
  /** Leaves matching requests unanswered, so their mutation stays pending. */
  const hangRequests = (match: (r: Request) => boolean) => {
    const real = globalThis.fetch
    vi.stubGlobal("fetch", (input: Request | string, init?: RequestInit) => {
      const request = typeof input === "string" ? new Request(input, init) : input
      return match(request) ? new Promise<Response>(() => {}) : real(input, init)
    })
  }
  const thread = (last: Partial<TestMessage> = {}) => [
    userMessage("First question", { id: "u1" }),
    reply("a1", "First answer", { prompt_id: "u1" }),
    userMessage("Second question", { id: "u2" }),
    reply("a2", "Second answer", { prompt_id: "u2", ...last }),
  ]

  it("offers Regenerate only on the last completed reply", async () => {
    setup({ messages: thread() })

    expect(await screen.findByText("Second answer")).toBeTruthy()
    expect(screen.getAllByRole("button", { name: "Regenerate" })).toHaveLength(1)
  })

  it("regenerates the last reply and shows the new one once its frame replaces the old by prompt_id", async () => {
    let watchedAtPost: string | null = null
    http.route(
      REGENERATE,
      () => {
        watchedAtPost = localStorage.getItem(TURNS_KEY)
        return { message_id: "a3" }
      },
      200,
    )
    setup({ messages: thread({ version_index: 2, version_count: 2 }) })
    await settled()

    await userEvent.click(await screen.findByRole("button", { name: "Regenerate" }))

    await waitFor(() =>
      expect(http.requests.some((r) => r.method === "POST" && r.path === REGENERATE)).toBe(true),
    )
    expect(http.requests.some(isSend)).toBe(false)
    expect(JSON.parse(watchedAtPost ?? "null")).toEqual({ s1: {} })

    // The new reply replaces the shown one for the same prompt, queued and live.
    act(() =>
      source().emit({
        event: "message",
        message: assistantMessage({ id: "a3", status: "queued", prompt_id: "u2" }),
      }),
    )
    await waitFor(() => expect(screen.queryByText("Second answer")).toBeNull())
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    expect(screen.getByRole("status", { name: "Thinking" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Previous version" })).toBeNull()
    expect(screen.getByText("First answer")).toBeTruthy()

    act(() => source().emit({ event: "text-delta", message_id: "a3", delta: "Third answer" }))
    expect(await screen.findByText("Third answer")).toBeTruthy()
  })

  it("hides Regenerate, disables the arrows and locks the composer while a regenerate is in flight", async () => {
    setup({ messages: thread({ version_index: 2, version_count: 2 }) })
    await screen.findByRole("button", { name: "Regenerate" })
    hangRequests((r) => r.method === "POST" && r.url.endsWith("/regenerate"))

    await userEvent.click(await screen.findByRole("button", { name: "Regenerate" }))

    await waitFor(() => expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull())
    expect(screen.getByRole("button", { name: "Previous version" })).toBeDisabled()
    expect(screen.getByPlaceholderText("Ask about your networks…")).toBeDisabled()
  })

  it("hides Regenerate and disables the arrows while a send is in flight", async () => {
    setup({ messages: thread({ version_index: 2, version_count: 2 }) })
    await screen.findByRole("button", { name: "Regenerate" })
    hangRequests((r) => r.method === "POST" && new URL(r.url).pathname === MESSAGES_PATH)
    await userEvent.type(screen.getByPlaceholderText("Ask about your networks…"), "Hi{Enter}")

    await waitFor(() => expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull())
    expect(screen.getByRole("button", { name: "Previous version" })).toBeDisabled()
  })

  it("keeps the arrows mounted but disabled while a version switch is pending", async () => {
    setup({ messages: thread({ version_index: 2, version_count: 2 }) })
    hangRequests((r) => r.method === "PUT" && r.url.endsWith("/active-version"))
    await userEvent.click(await screen.findByRole("button", { name: "Previous version" }))

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Previous version" })).toBeDisabled(),
    )
    expect(screen.getByRole("button", { name: "Next version" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull()
  })

  it("steps to the previous version with a PUT and shows the reply its frame swaps in", async () => {
    http.route(ACTIVE, null, 204)
    setup({ messages: thread({ version_index: 2, version_count: 2 }) })
    await settled()

    expect(await screen.findByText("2/2")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Next version" })).toBeDisabled()
    await userEvent.click(screen.getByRole("button", { name: "Previous version" }))

    await waitFor(() =>
      expect(http.requests.find((r) => r.method === "PUT" && r.path === ACTIVE)?.body).toEqual({
        index: 1,
      }),
    )
    act(() =>
      source().emit({
        event: "message",
        message: reply("a2b", "Older answer", {
          prompt_id: "u2",
          version_index: 1,
          version_count: 2,
        }),
      }),
    )

    expect(await screen.findByText("Older answer")).toBeTruthy()
    expect(screen.queryByText("Second answer")).toBeNull()
    expect(screen.getByText("1/2")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Previous version" })).toBeDisabled()
  })
})

describe("ChatPane change card undo", () => {
  const marked = () =>
    useLayoutStore.getState().projects.p1.history.past.some((e) => e.kind === "turn")
  const UNDO_PATH = (id: string) => `${MESSAGES_PATH}/${id}/undo`
  const isUndo = (id: string) => (r: RecordedRequest) =>
    r.method === "POST" && r.path === UNDO_PATH(id)
  const card = (over: Partial<ChangeCardPart> = {}): ChangeCardPart => ({
    type: "change-card",
    files: [{ path: "config.yaml", status: "modified", additions: 1, deletions: 0 }],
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
    ...over,
  })
  beforeEach(() => http.route("/api/v1/projects/p1", PROJECT, 200))
  const turn = (id: string, over: Partial<ChangeCardPart> = {}) =>
    assistantMessage({ id, parts: { version: 1, parts: [card(over)] } })

  it("offers Undo turn on the last reply only", async () => {
    setup({
      messages: [
        userMessage("one", { id: "u1" }),
        turn("a1"),
        userMessage("two", { id: "u2" }),
        turn("a2"),
      ],
    })

    expect(await screen.findAllByTestId("change-card")).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: "Undo turn" })).toHaveLength(1)
    const last = screen.getAllByTestId("change-card")[1]
    expect(last.querySelector("button")).not.toBeNull()
  })

  const undone = {
    undone: {
      stopped_runs: [],
      kept_runs: [],
      kept_reports: [],
      kept_files: [],
      study_steps: [],
      restored_files: 1,
    },
  }

  /** A ledger whose turn a1 opened `tab` in group 0 beside `mate`. */
  function turnOpenedBeside(tab: TabDescriptor, mate: TabDescriptor) {
    localStorage.setItem(
      TURNS_KEY,
      JSON.stringify({
        s1: {
          a1: {
            applied: 1,
            opened: [{ ref: refOf(tab), group: 0, mates: [refOf(mate)], others: [] }],
            closed: [],
            activeBefore: [],
            shownAfter: [],
            sections: [],
          },
        },
      }),
    )
  }

  it("posts the undo and reverts the turn's tabs", async () => {
    const A = { kind: "network", path: "a", projectId: "p1" } as const
    const B = { kind: "network", path: "b", projectId: "p1" } as const
    useLayoutStore.setState({ projects: {}, activeProjectId: "p1" })
    useLayoutStore.getState().open(A)
    useLayoutStore.getState().open(B)
    turnOpenedBeside(B, A)
    useLayoutStore.getState().markTurn("p1", { sessionId: "s1", messageId: "a1" })
    http.route(UNDO_PATH("a1"), undone, 200)
    setup({ messages: [userMessage("go", { id: "u1" }), turn("a1")] })

    await userEvent.click(await screen.findByRole("button", { name: "Undo turn" }))

    await waitFor(() => expect(http.requests.some(isUndo("a1"))).toBe(true))
    const slice = () => useLayoutStore.getState().projects.p1
    await waitFor(() => expect(marked()).toBe(false))
    const tabs = slice().history.present.groups.flatMap((g) => g.tabs.map((t) => t.ref))
    expect(tabs).toEqual([refOf(A)])
  })
})
