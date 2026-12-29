type Bounds = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

interface GroupCheck {
  count: number;
  overlaps: Array<{ group: string; a: string; b: string; overlapArea: number }>;
  outOfBounds: Array<{ group: string; item: string; rect: Bounds; paneRect: Bounds }>;
}

interface VisualGeometry {
  scrollWidth: number;
  clientWidth: number;
  overflowX: number;
  layout: string | null;
  topbarCheck: GroupCheck;
  issueHeaderInMain: GroupCheck;
  issueHeaderInSelf: GroupCheck;
  chatCheck: GroupCheck;
  chatTabInfo: {
    present: boolean;
    text: string;
    expectedTag: string;
    btnWidth: number;
    btnScrollDelta: number;
    labelScrollDelta: number;
  };
  paneBoundsViolations: Array<{ pane: string | null; left: number; right: number; clientWidth: number }>;
  hasStaleResultBanner: boolean;
}

export function evaluateVisualGeometry(
  page: { evaluate(fn: (issueId: string) => VisualGeometry, arg: string): Promise<VisualGeometry> },
  expectedIssueId: string,
): Promise<VisualGeometry>;
