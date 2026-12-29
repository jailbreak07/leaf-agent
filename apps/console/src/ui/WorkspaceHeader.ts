import { createContext } from "react";

// Undefined outside the workspace, null while hidden or waiting for the pane header to mount.
export const WorkspaceHeader = createContext<HTMLElement | null | undefined>(undefined);
