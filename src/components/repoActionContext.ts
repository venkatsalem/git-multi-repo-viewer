/** What App gives the popups so they can run git operations safely. */
export interface RepoActionContext {
  /** Save / Don't Save / Cancel for unsaved editor edits in these repos; false = abort. */
  guard: (repoPaths: string[]) => Promise<boolean>;
  notify: (kind: 'success' | 'error', message: string) => void;
  /** Re-scan the workspace (and the commit list when `commits` is true). */
  refresh: (commits?: boolean) => Promise<void>;
}
