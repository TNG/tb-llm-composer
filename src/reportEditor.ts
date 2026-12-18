/**
 * In-place editing of a rendered report, shared by the report and workflow results windows: the toggle
 * swaps the rendered report for a textarea of its markdown; finishing (toggle or Ctrl+Enter) hands the
 * edited text to `save`, cancelling (Escape) hands back the unchanged text — `save` re-renders either way.
 */
export class ReportEditor {
  private textarea: HTMLTextAreaElement | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly toggle: HTMLButtonElement,
    private readonly text: () => string,
    private readonly save: (text: string) => void,
  ) {
    toggle.addEventListener("click", () => (this.editing ? this.finish() : this.start()));
    this.updateToggle();
  }

  get editing(): boolean {
    return this.textarea !== null;
  }

  start(): void {
    if (this.editing) return;
    const textarea = document.createElement("textarea");
    textarea.className = "report-editor";
    textarea.value = this.text();
    textarea.setAttribute("aria-label", "Report text (Markdown)");
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        this.finish();
      } else if (event.key === "Escape") {
        event.preventDefault();
        this.cancel();
      }
    });
    this.textarea = textarea;
    this.container.replaceChildren(textarea);
    this.updateToggle();
    textarea.focus();
  }

  /** Keep the edited text (no-op when not editing). */
  finish(): void {
    const textarea = this.textarea;
    if (!textarea) return;
    this.textarea = null;
    this.updateToggle();
    this.save(textarea.value);
  }

  /** Drop the edits and show the report as it was. */
  cancel(): void {
    if (!this.textarea) return;
    this.textarea = null;
    this.updateToggle();
    this.save(this.text());
  }

  private updateToggle(): void {
    const label = this.editing ? "Done editing (Ctrl+Enter); Esc discards" : "Edit report";
    this.toggle.textContent = this.editing ? "Done" : "Edit";
    this.toggle.title = label;
    this.toggle.setAttribute("aria-label", label);
    this.toggle.setAttribute("aria-pressed", `${this.editing}`);
  }
}
