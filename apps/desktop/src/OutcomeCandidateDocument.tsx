import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { normalizeForFind } from "./normalizeForFind";
import {
  type PreparedOutcomeCandidate,
  describeLocalAccountError,
  readOutcomeCandidateDocument,
} from "./session";

const useStyles = makeStyles({
  block: { marginTop: tokens.spacingVerticalM },
  heading: {
    fontSize: tokens.fontSizeBase300,
    marginTop: 0,
    marginBottom: tokens.spacingVerticalXS,
  },
  body: { fontSize: tokens.fontSizeBase200, marginTop: 0, marginBottom: tokens.spacingVerticalS },
  document: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    maxHeight: "24rem",
    overflowY: "auto",
    // Keep surrounding lines visible when Find scrolls a match to the nearest edge.
    scrollPaddingBlock: "25%",
    margin: 0,
  },
  findBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
    marginTop: tokens.spacingVerticalS,
    marginBottom: tokens.spacingVerticalS,
  },
  findLabel: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
  },
  findInput: {
    fontFamily: tokens.fontFamilyBase,
    fontSize: tokens.fontSizeBase200,
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
    minWidth: "12rem",
  },
  findStatus: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
  },
  match: {
    backgroundColor: tokens.colorPaletteYellowBackground2,
    color: tokens.colorNeutralForeground1,
    borderRadius: tokens.borderRadiusSmall,
    "@media (forced-colors: active)": {
      forcedColorAdjust: "none",
      backgroundColor: "Mark",
      color: "MarkText",
    },
  },
  currentMatch: {
    backgroundColor: tokens.colorPaletteMarigoldBackground2,
    color: tokens.colorNeutralForeground1,
    borderRadius: tokens.borderRadiusSmall,
    outline: `2px solid ${tokens.colorBrandStroke1}`,
    fontWeight: tokens.fontWeightSemibold,
    "@media (forced-colors: active)": {
      forcedColorAdjust: "none",
      backgroundColor: "Highlight",
      color: "HighlightText",
      outline: "2px solid Highlight",
    },
  },
});

const MAX_TRACKED_MATCHES = 1_000;
const MAX_HIGHLIGHTED_MARKS = 200;

interface MatchSpan {
  readonly start: number;
  readonly end: number;
}

interface MatchScan {
  readonly spans: readonly MatchSpan[];
  readonly hasMore: boolean;
}

/** Literal case-insensitive scan bounded to MAX_TRACKED_MATCHES non-overlapping spans.
 *  Uses whole-string lowercase + final-sigma normalization on both sides and maps expanded
 *  codepoints back to exact original UTF-16 offsets via per-codepoint lowered lengths.
 *  Never constructs a RegExp. */
function findLiteralMatches(text: string, query: string): MatchScan {
  if (query === "") return { spans: [], hasMore: false };
  const needle = normalizeForFind(query);
  if (needle === "") return { spans: [], hasMore: false };

  const lowered = normalizeForFind(text);
  const spans: MatchSpan[] = [];
  let hasMore = false;

  if (lowered.length === text.length) {
    let cursor = 0;
    while (cursor <= lowered.length - needle.length) {
      const found = lowered.indexOf(needle, cursor);
      if (found === -1) break;
      if (spans.length >= MAX_TRACKED_MATCHES) {
        hasMore = true;
        break;
      }
      const end = found + needle.length;
      spans.push({ start: found, end });
      cursor = end;
    }
    return { spans, hasMore };
  }

  const origStart: number[] = [];
  const origEnd: number[] = [];
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i);
    const unitLength = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    const loweredLength = text.slice(i, i + unitLength).toLowerCase().length;
    for (let j = 0; j < loweredLength; j += 1) {
      origStart.push(i);
      origEnd.push(i + unitLength);
    }
    i += unitLength;
  }

  if (origStart.length === 0) return { spans, hasMore };

  let cursor = 0;
  while (cursor <= lowered.length - needle.length) {
    const found = lowered.indexOf(needle, cursor);
    if (found === -1) break;
    const end = found + needle.length;
    const mappedStart = origStart[Math.min(found, origStart.length - 1)];
    const mappedEnd = origEnd[Math.min(end - 1, origEnd.length - 1)];
    cursor = end;
    if (mappedEnd <= mappedStart) continue;
    if (spans.length > 0 && mappedStart < spans[spans.length - 1].end) continue;
    if (spans.length >= MAX_TRACKED_MATCHES) {
      hasMore = true;
      break;
    }
    spans.push({ start: mappedStart, end: mappedEnd });
  }
  return { spans, hasMore };
}

/** This surface's two closed codes. Everything else keeps the meaning it already had: an account or
 *  session refusal relabelled as a candidate problem would be a false explanation. */
const CODE_COPY: Record<string, string> = {
  outcome_candidate_not_found: "That Outcome candidate is not available in this Workspace.",
  outcome_candidate_unavailable: "Beacon could not verify this Outcome candidate.",
};

function codeOf(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : undefined;
  return typeof code === "string" ? code : undefined;
}

/** The codes this surface FORWARDS unchanged, so the session and transport keep the meanings they
 *  already have. Membership in a known vocabulary, never the presence of a `code` field.
 *
 *  MEASURED, and it is the same lesson root taught the C6 lane: "it has a code" is not a predicate.
 *  A fatal `TextDecoder` failure is a Node `TypeError` carrying
 *  `code: "ERR_ENCODING_INVALID_ENCODED_DATA"`, so a presence test routed an invalid-UTF-8 reply --
 *  this client refusing bytes -- into the account describer, and the Operator was told "Beacon could
 *  not complete that local request." My own bar caught it. */
const FORWARDED_CODES: ReadonlySet<string> = new Set([
  "not_authenticated",
  "authentication_failed",
  "authentication_throttled",
  "credential_disabled",
  "invalid_session_timeout",
  "account_service_unavailable",
  "local_request_failed",
]);

/** A shape, binding, base64 or UTF-8 fault is this client refusing a reply, and it is UNAVAILABLE --
 *  never an absence, and never the raw diagnostic, which stays in the thrown error for a developer
 *  and out of the Operator's sentence. Anything this surface does not recognise lands here too. */
function describeReadError(error: unknown): string {
  const code = codeOf(error);
  if (code !== undefined && code in CODE_COPY) return CODE_COPY[code];
  if (code !== undefined && FORWARDED_CODES.has(code)) return describeLocalAccountError(error);
  return CODE_COPY.outcome_candidate_unavailable;
}

export function OutcomeCandidateDocument({
  receipt,
  children,
}: {
  receipt: PreparedOutcomeCandidate;
  children?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles();
  const headingId = useId();
  const documentId = useId();
  const findInputId = useId();
  const [pending, setPending] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const activeMarkRef = useRef<HTMLElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  /** ONE lifetime counter, read at CALLBACK time through a ref. Bumped by a changed held identity,
   *  by a newer attempt and by unmount.
   *
   *  Not a comparison against a captured identity: Mission A to B and back to A holds the SAME
   *  digest both times, so a value comparison would happily attach the first attempt's reply to the
   *  second receipt. A counter cannot: it only ever moves forward. */
  const live = useRef({ generation: 0, identity: `${receipt.missionId}/${receipt.manifestDigest.value}` });

  function fresh(): number {
    live.current.generation += 1;
    return live.current.generation;
  }

  function stale(mine: number): boolean {
    return live.current.generation !== mine;
  }

  // A different held candidate inherits NOTHING: not text, not a failure, not a pending read.
  useEffect(() => {
    const identity = `${receipt.missionId}/${receipt.manifestDigest.value}`;
    if (live.current.identity === identity) return;
    live.current.identity = identity;
    live.current.generation += 1;
    setPending(false);
    setText(null);
    setFailure("");
    setFindQuery("");
    setActiveMatchIndex(0);
  }, [receipt.missionId, receipt.manifestDigest.value]);

  useEffect(() => {
    const lifetime = live;
    return () => {
      lifetime.current.generation += 1;
    };
  }, []);

  /** The explicit read, and the explicit retry: the SAME held identity, read again. Never a
   *  re-prepare, never a write, and never on a timer. */
  function read(): void {
    if (pending) return;
    const mine = fresh();
    setPending(true);
    setText(null);
    setFailure("");
    setFindQuery("");
    setActiveMatchIndex(0);
    readOutcomeCandidateDocument(receipt).then(
      (loaded) => {
        if (stale(mine)) return;
        setPending(false);
        setText(loaded.text);
      },
      (error: unknown) => {
        if (stale(mine)) return;
        setPending(false);
        setFailure(describeReadError(error));
      },
    );
  }

  const scan = useMemo(
    () => (text === null ? { spans: [], hasMore: false } : findLiteralMatches(text, findQuery)),
    [text, findQuery],
  );
  const matchCount = scan.spans.length;
  const currentMatchIndex = matchCount === 0 ? 0 : activeMatchIndex % matchCount;

  useEffect(() => {
    if (text === null || matchCount === 0) return;
    activeMarkRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [text, findQuery, currentMatchIndex, matchCount]);

  function stepMatch(delta: 1 | -1): void {
    if (matchCount === 0) return;
    setActiveMatchIndex((current) => (current + delta + matchCount) % matchCount);
  }

  function clearFind(): void {
    setFindQuery("");
    setActiveMatchIndex(0);
    findInputRef.current?.focus();
  }

  function renderDocumentContent(loadedText: string): React.ReactNode {
    if (matchCount === 0) return loadedText;
    const half = Math.floor(MAX_HIGHLIGHTED_MARKS / 2);
    const maxStart = Math.max(0, matchCount - MAX_HIGHLIGHTED_MARKS);
    const windowStart = Math.min(Math.max(0, currentMatchIndex - half), maxStart);
    const windowEnd = Math.min(matchCount, windowStart + MAX_HIGHLIGHTED_MARKS);

    const nodes: React.ReactNode[] = [];
    let cursor = 0;
    for (let i = windowStart; i < windowEnd; i += 1) {
      const span = scan.spans[i];
      if (span.start > cursor) {
        nodes.push(loadedText.slice(cursor, span.start));
      }
      const isCurrent = i === currentMatchIndex;
      nodes.push(
        <mark
          key={`${span.start}-${span.end}`}
          ref={isCurrent ? activeMarkRef : undefined}
          className={isCurrent ? styles.currentMatch : styles.match}
          data-match-state={isCurrent ? "current" : "match"}
        >
          {loadedText.slice(span.start, span.end)}
        </mark>,
      );
      cursor = span.end;
    }
    if (cursor < loadedText.length) {
      nodes.push(loadedText.slice(cursor));
    }
    // Remount the highlighted inline tree when the find query, rendered mark window, or active
    // match changes so WebKitGTK invalidates offscreen scroll tiles instead of painting stale hits.
    return <span key={`${findQuery}:${windowStart}:${windowEnd}:${currentMatchIndex}`}>{nodes}</span>;
  }

  const findStatusText =
    findQuery === ""
      ? ""
      : matchCount === 0
        ? "No matches"
        : scan.hasMore
          ? `${currentMatchIndex + 1} of ${MAX_TRACKED_MATCHES}+ (showing first ${MAX_TRACKED_MATCHES})`
          : `${currentMatchIndex + 1} of ${matchCount}`;

  return (
    <section className={styles.block} aria-labelledby={headingId}>
      <h5 className={styles.heading} id={headingId}>
        Candidate document
      </h5>
      <p className={styles.body}>
        This is the stored candidate text. Viewing it does not evaluate or publish it.
      </p>
      <Button disabledFocusable={pending} onClick={read}>
        {failure === "" ? "View candidate document" : "Read again"}
      </Button>
      {pending && <p className={styles.body}>Reading candidate document…</p>}
      {!pending && text === null && failure === "" && (
        <p className={styles.body}>Candidate document is not loaded.</p>
      )}
      {failure !== "" && <p className={styles.body} role="alert">{failure}</p>}
      {text !== null && (
        <>
          <p className={styles.body} id={documentId}>
            Stored candidate text
          </p>
          {/* TEXT, never markup: slices are rendered as React text children, so a document that
              contains `<em>` shows those characters. Highlight marks preserve exact textContent
              and are bounded to MAX_HIGHLIGHTED_MARKS around the active match. */}
          <pre className={styles.document} aria-labelledby={documentId} tabIndex={0}>
            {renderDocumentContent(text)}
          </pre>
          <div className={styles.findBar} role="search" aria-label="Candidate document find controls">
            <label className={styles.findLabel} htmlFor={findInputId}>
              Find in candidate document
            </label>
            <input
              ref={findInputRef}
              id={findInputId}
              className={styles.findInput}
              type="text"
              value={findQuery}
              onChange={(event) => {
                setFindQuery(event.target.value);
                setActiveMatchIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  stepMatch(event.shiftKey ? -1 : 1);
                } else if (event.key === "Escape" && findQuery !== "") {
                  event.preventDefault();
                  clearFind();
                }
              }}
            />
            <Button
              size="small"
              disabled={matchCount === 0}
              onClick={() => stepMatch(-1)}
            >
              Previous match
            </Button>
            <Button
              size="small"
              disabled={matchCount === 0}
              onClick={() => stepMatch(1)}
            >
              Next match
            </Button>
            <Button size="small" disabled={findQuery === ""} onClick={clearFind}>
              Clear find
            </Button>
            <span className={styles.findStatus} role="status" aria-live="polite">
              {findStatusText}
            </span>
          </div>
          {children}
        </>
      )}
    </section>
  );
}
