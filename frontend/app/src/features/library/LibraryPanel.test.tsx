import { screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useDialogStore } from "@/lib/stores/dialogs"
import { decodeLayout, encodeLayout } from "@/workspace/layout/codec"
import { resetLayoutStore, stageKeys } from "@/workspace/layout/test-support"
import { openTab, useLayoutStore, type TabDescriptor } from "@/workspace"
import {
  EMPTY_CONTENTS,
  LIST_META,
  NETWORK_ENTRY,
  RUN,
  renderApp,
  stubFetch,
  type FetchStub,
} from "@/test/query-harness"
import { LibraryPanel } from "./LibraryPanel"

const project = (role: "owner" | "editor" | "viewer") => ({
  id: "A",
  name: "Alpha",
  effective_role: role,
  instance_visible: false,
  via_admin: false,
  path_missing: false,
  name_is_default: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
})

const network = (path: string, name: string) => ({
  ...NETWORK_ENTRY,
  path,
  name,
  origin: "upload" as const,
})
const runRow = (id: string, status: (typeof RUN)["status"]) => ({
  ...RUN,
  id,
  project_id: "A",
  configfile: `config/${id}.yaml`,
  status,
})

let stub: FetchStub

beforeEach(() => {
  stub = stubFetch()
  resetLayoutStore()
  useLayoutStore.getState().setActiveProject("A")
  useDialogStore.setState({ open: null })
  stub.route("/api/v1/projects/", { data: [project("owner")], meta: LIST_META })
  stub.route("/api/v1/projects/A", project("owner"))
  stub.route("/api/v1/projects/A/contents", EMPTY_CONTENTS)
  stub.route("/api/v1/projects/A/documents", [])
  stub.route("/api/v1/projects/A/networks", {
    data: [network("n1", "Base case"), network("n2", "Winter peak")],
  })
  stub.route("/api/v1/runs/", {
    data: [runRow("r1", "RUNNING")],
    meta: { ...LIST_META, total: 1, count: 1 },
  })
})

/** The panel once every list has landed, so no row is replaced under a click. */
async function renderPanel(onOpen: (desc: TabDescriptor) => void = openTab) {
  renderApp(<LibraryPanel projectId="A" onOpen={onOpen} />, {
    route: "/projects/A",
    stub,
    auth: { version: { runs_enabled: true } },
  })
  await screen.findByRole("button", { name: /r1/i })
  await screen.findByRole("button", { name: /base case/i })
}

describe("LibraryPanel", () => {
  it("shows no count in the search box until every list has loaded", async () => {
    renderApp(<LibraryPanel projectId="A" onOpen={openTab} />, {
      route: "/projects/A",
      stub,
      auth: { version: { runs_enabled: true } },
    })
    const search = screen.getByRole("textbox", { name: "Search library" })
    expect(search).toHaveAttribute("placeholder", "Search library")
    await screen.findByRole("button", { name: /r1/i })
    await screen.findByRole("button", { name: /base case/i })
    expect(search.getAttribute("placeholder")).toMatch(/^Search \d+ things?$/)
  })

  it("limits the sections to the selected kinds, and presses All when none is", async () => {
    await renderPanel()
    const filters = screen.getByRole("group", { name: "Filter by kind" })
    await screen.findByRole("button", { name: /base case/i })
    await screen.findByRole("button", { name: /r1/i })
    expect(within(filters).getByRole("button", { name: "All", pressed: true })).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Runs", pressed: false }))
    await userEvent.click(screen.getByRole("button", { name: "Runs", pressed: true }))
    expect(await screen.findByRole("button", { name: /base case/i })).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Runs", pressed: false }))
    expect(screen.getByRole("button", { name: /r1/i })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /base case/i })).toBeNull()
    expect(within(filters).getByRole("button", { name: "All", pressed: false })).toBeInTheDocument()
    await userEvent.click(within(filters).getByRole("button", { name: "All" }))
    expect(await screen.findByRole("button", { name: /base case/i })).toBeInTheDocument()
    expect(
      within(filters).getByRole("button", { name: "Runs", pressed: false }),
    ).toBeInTheDocument()
  })

  it("hands a click to onOpen instead of opening itself", async () => {
    const onOpen = vi.fn()
    await renderPanel(onOpen)
    await userEvent.click(await screen.findByRole("button", { name: /base case/i }))
    expect(onOpen).toHaveBeenCalledWith({ kind: "network", path: "n1", projectId: "A" })
    expect(stageKeys()).toEqual([])
  })

  it("exposes the row menu", async () => {
    await renderPanel()
    const row = await screen.findByRole("button", { name: /base case/i })
    await userEvent.click(within(row).getByRole("button", { name: "Row actions" }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }))
    expect(useDialogStore.getState().open).toMatchObject({ kind: "delete-network", path: "n1" })
  })

  it("shows a run's status and sets the destructive Delete apart, last, under a separator", async () => {
    await renderPanel()
    const row = await screen.findByRole("button", { name: /r1/i })
    expect(within(row).getByRole("status", { name: "Running" })).toBeInTheDocument()
    await userEvent.click(within(row).getByRole("button", { name: "Row actions" }))
    const menu = await screen.findByRole("menu")
    const items = within(menu).getAllByRole("menuitem")
    const del = within(menu).getByRole("menuitem", { name: "Delete" })
    expect(del).toHaveAttribute("data-variant", "destructive")
    expect(items[items.length - 1]).toBe(del)
    expect(del.previousElementSibling).toHaveAttribute("role", "separator")
  })

  it("folds older run groups under a header that shows the run and opens it", async () => {
    stub.route("/api/v1/projects/A/networks", {
      data: [
        { ...network("ra.nc", "Newer net"), run_id: "r1" },
        { ...network("rb.nc", "Older net"), run_id: "r2" },
      ],
    })
    stub.route("/api/v1/runs/", {
      data: [runRow("r1", "RUNNING"), runRow("r2", "COMPLETED")],
      meta: { ...LIST_META, total: 2, count: 2 },
    })
    renderApp(<LibraryPanel projectId="A" onOpen={openTab} />, {
      route: "/projects/A",
      stub,
      auth: { version: { runs_enabled: true } },
    })
    const newer = await screen.findByRole("button", { name: /r1\.yaml/, expanded: true })
    const older = screen.getByRole("button", { name: /r2\.yaml/, expanded: false })
    expect(within(newer).getByRole("img", { name: "Running" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /newer net/i })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /older net/i })).toBeNull()

    await userEvent.click(older)
    expect(older).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("button", { name: /older net/i })).toBeInTheDocument()

    await userEvent.pointer({ keys: "[MouseRight]", target: newer })
    await userEvent.click(await screen.findByRole("menuitem", { name: "Open run" }))
    expect(stageKeys()).toEqual(["run:r1"])
  })

  it("opens a group the user folded when a search matches inside it", async () => {
    stub.route("/api/v1/projects/A/networks", {
      data: [{ ...network("ra.nc", "Newer net"), run_id: "r1" }],
    })
    renderApp(<LibraryPanel projectId="A" onOpen={openTab} />, {
      route: "/projects/A",
      stub,
      auth: { version: { runs_enabled: true } },
    })
    await userEvent.click(await screen.findByRole("button", { name: /r1\.yaml/, expanded: true }))
    expect(screen.queryByRole("button", { name: /newer net/i })).toBeNull()
    await userEvent.type(screen.getByRole("textbox", { name: "Search library" }), "newer")
    expect(screen.getByRole("button", { name: /newer net/i })).toBeInTheDocument()
  })

  it("offers no kind filter for a kind the server has disabled", async () => {
    renderApp(<LibraryPanel projectId="A" onOpen={openTab} />, {
      route: "/projects/A",
      stub,
      auth: { version: { runs_enabled: false } },
    })
    await screen.findByRole("button", { name: /base case/i })
    const filters = screen.getByRole("group", { name: "Filter by kind" })
    expect(within(filters).queryByRole("button", { name: "Runs" })).toBeNull()
    expect(within(filters).getByRole("button", { name: "Networks" })).toBeInTheDocument()
  })

  it("keeps a New menu on each section and words the footer hint for groups", async () => {
    await renderPanel()
    await screen.findByRole("button", { name: /base case/i })
    expect(screen.getByRole("button", { name: "New reports" })).toBeInTheDocument()
    const hint = screen.getByText(/drag to open in a group/)
    expect(hint.textContent).not.toMatch(/pane|gap|split/i)
  })
})

describe("the library surface", () => {
  it("opens as a tab and its link token round-trips", () => {
    openTab({ kind: "library", projectId: "A" })
    expect(stageKeys()).toEqual(["library:"])
    const slice = useLayoutStore.getState().projects.A
    const hash = encodeLayout(slice.history.present)
    expect(hash).toBe("#v2/lib.")
    const decoded = decodeLayout(hash!, "A")
    expect("layout" in decoded && encodeLayout(decoded.layout)).toBe(hash)
  })
})
