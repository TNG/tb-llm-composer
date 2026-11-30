import _LastError = browser.runtime._LastError;
import Tab = browser.tabs.Tab;
import OnClickData = browser.menus.OnClickData;

import { executeLlmAction, type LlmPluginAction } from "./llmButtonClickHandling";
import { getWorkflows } from "./workflows";

export const defaultMenuEntries: browser.menus._CreateCreateProperties[] = [
  {
    id: "summarize",
    contexts: ["compose_action_menu"],
    title: "Summarize",
    enabled: true,
  },
  {
    id: "compose",
    contexts: ["compose_action_menu"],
    title: "Compose",
    enabled: true,
  },
];

// Toolbar action menu, shown in the main mail window. Native menu entries so it
// looks identical to the compose_action menu (Summarize/Compose) above, rather
// than a custom HTML popup.
export const actionMenuEntries: browser.menus._CreateCreateProperties[] = [
  {
    id: "organise-folder",
    contexts: ["action_menu"],
    title: "Organise Folder",
    enabled: true,
  },
  {
    id: "create-report",
    contexts: ["action_menu"],
    title: "Create Report",
    enabled: true,
  },
];

export const cancelRequestMenuEntry: browser.menus._CreateCreateProperties = {
  id: "cancel",
  contexts: ["compose_action_menu"],
  title: "Cancel Request",
  enabled: true,
};

// Toolbar submenu listing the saved workflows (run-workflow:<id>) plus editor and last-results entries.
export const WORKFLOWS_MENU_ID = "workflows";
export const RUN_WORKFLOW_MENU_PREFIX = "run-workflow:";
export const EDIT_WORKFLOWS_MENU_ID = "edit-workflows";
export const WORKFLOW_RESULTS_MENU_ID = "workflow-results";

/** The workflow submenu: one run entry per workflow, then the editor and the last results. */
export async function workflowMenuEntries(): Promise<browser.menus._CreateCreateProperties[]> {
  let workflows: Awaited<ReturnType<typeof getWorkflows>> = [];
  try {
    workflows = await getWorkflows();
  } catch (error) {
    console.warn("MENU: could not read workflows:", error);
  }
  const child = (props: browser.menus._CreateCreateProperties): browser.menus._CreateCreateProperties => ({
    contexts: ["action_menu"],
    parentId: WORKFLOWS_MENU_ID,
    enabled: true,
    ...props,
  });
  return [
    { id: WORKFLOWS_MENU_ID, contexts: ["action_menu"], title: "Workflows", enabled: true },
    ...workflows.map((workflow) => child({ id: `${RUN_WORKFLOW_MENU_PREFIX}${workflow.id}`, title: workflow.name })),
    ...(workflows.length > 0 ? [child({ id: "workflows-separator", type: "separator" })] : []),
    child({ id: EDIT_WORKFLOWS_MENU_ID, title: "Edit Workflows…" }),
    child({ id: WORKFLOW_RESULTS_MENU_ID, title: "Last Workflow Results" }),
  ];
}

/** Rebuild the workflow submenu (after workflows were added, renamed or deleted). */
export async function refreshWorkflowMenu(): Promise<void> {
  // Removing the parent removes its children too.
  await removeMenuEntry(WORKFLOWS_MENU_ID);
  for (const menuEntry of await workflowMenuEntries()) {
    await addMenuEntry(menuEntry);
  }
  await refreshMenus();
}

// Shown in place of the toolbar action entries while a job (organise run or workflow) is running:
// a single top-level entry that displays progress and doubles as an abort button, mirroring the
// compose_action "Cancel Request" behaviour. The title leads with "Cancel" so it is obvious the
// entry aborts the run, with the live progress appended.
export const cancelJobMenuEntry: browser.menus._CreateCreateProperties = {
  id: "cancel-job",
  contexts: ["action_menu"],
  title: "Cancel",
  enabled: true,
};

/** Swap the toolbar action entries for a single progress/cancel entry titled `title`. */
export async function showJobProgressMenu(title: string): Promise<void> {
  for (const menuEntry of actionMenuEntries) {
    await removeMenuEntry(menuEntry.id);
  }
  await removeMenuEntry(WORKFLOWS_MENU_ID);
  await addMenuEntry({ ...cancelJobMenuEntry, title });
}

/** Update the progress/cancel entry's title. */
export async function updateJobProgressMenu(title: string): Promise<void> {
  try {
    await browser.menus.update(cancelJobMenuEntry.id as string, { title });
    await browser.menus.refresh();
  } catch (error) {
    console.info("MENU: could not update job progress entry:", error);
  }
}

/** Restore the normal toolbar action entries once a job ends. */
export async function restoreActionMenu(): Promise<void> {
  await removeMenuEntry(cancelJobMenuEntry.id);
  for (const menuEntry of [...actionMenuEntries, ...(await workflowMenuEntries())]) {
    await addMenuEntry(menuEntry);
  }
  // Reflect the swap in an already-open menu, mirroring the progress-update path.
  await refreshMenus();
}

async function refreshMenus(): Promise<void> {
  try {
    await browser.menus.refresh();
  } catch (error) {
    console.info("MENU: could not refresh menus:", error);
  }
}

export async function addLlmActionsToMenu() {
  await browser.menus.removeAll();
  for (const menuEntry of [...defaultMenuEntries, ...actionMenuEntries, ...(await workflowMenuEntries())]) {
    await addMenuEntry(menuEntry);
  }
}

export async function addMenuEntry(createData: browser.menus._CreateCreateProperties) {
  console.log(`MENU: add '${createData.title}' option`);
  // Append keyboard shortcut to menu title if available
  const shortcut = (await browser.commands.getAll())
    .filter((cmd) => cmd.name === createData.id)
    .map((cmd) => cmd.shortcut)[0];
  // biome-ignore lint/suspicious/noExplicitAny: workaround for missing type definitions
  const { promise, resolve, reject } = (Promise as any).withResolvers();
  let error: _LastError | undefined;
  const id = browser.menus.create(
    {
      ...createData,
      title: shortcut ? `${createData.title} (${shortcut})` : createData.title,
    },
    () => {
      error = browser.runtime.lastError; // Either null or an Error object.
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    },
  );

  try {
    await promise;
    console.info(`MENU: Successfully created menu entry <${id}>`);
  } catch (error) {
    if ((error as Error).message.includes("already exists")) {
      console.info(`MENU: The menu entry <${id}> exists already and was not added again.`);
    } else {
      console.error("Failed to create menu entry:", createData, error);
    }
  }

  return id;
}

export async function handleMenuClickListener(info: OnClickData, tab?: Tab): Promise<void> {
  if (tab === undefined || tab.id === undefined) {
    console.error(`No tab id found, ignoring "${info.menuItemId}" menu click`);
    return;
  }
  await executeLlmAction(info.menuItemId as LlmPluginAction, tab);
}

export async function enableSummarizeMenuEntryIfReply(tab: Tab): Promise<void> {
  if (tab.id) {
    const tabDetails = await browser.compose.getComposeDetails(tab.id);
    if (tabDetails.type === "reply") {
      await browser.menus.update("summarize", {
        enabled: true,
      });
    } else {
      await browser.menus.update("summarize", {
        enabled: false,
      });
    }
  }
}

export async function addCancelRequestMenuEntry() {
  console.log("MENU: replace compose_action entries with 'Cancel request' option");
  // Only swap out the compose_action entries; leave the toolbar action menu
  // (organise/report) intact so it stays usable while a compose request runs.
  for (const menuEntry of defaultMenuEntries) {
    await removeMenuEntry(menuEntry.id);
  }
  await addMenuEntry(cancelRequestMenuEntry);
}

async function removeMenuEntry(id: browser.menus._CreateCreateProperties["id"]): Promise<void> {
  if (id === undefined) return;
  try {
    await browser.menus.remove(id);
  } catch (error) {
    // The entry may not exist yet (e.g. first run); that is not an error here.
    console.info(`MENU: could not remove menu entry <${id}>:`, error);
  }
}
