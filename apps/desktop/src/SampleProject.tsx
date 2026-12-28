import { Button, makeStyles, shorthands, tokens } from "@fluentui/react-components";
import { useEffect, useRef, useState } from "react";

import {
  installSampleProject,
  loadSampleProjectStatus,
  type SampleProjectInstallResult,
  type SampleProjectStatus,
} from "./session";

const useStyles = makeStyles({
  card: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    marginBottom: tokens.spacingVerticalXXL,
    ...shorthands.padding(tokens.spacingVerticalL, tokens.spacingHorizontalL),
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground1,
  },
  eyebrow: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.08em",
    margin: 0,
    textTransform: "uppercase",
  },
  heading: { fontSize: tokens.fontSizeBase500, margin: 0 },
  body: { color: tokens.colorNeutralForeground2, margin: 0, maxWidth: "62ch" },
  details: {
    fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace",
    fontSize: tokens.fontSizeBase200,
    overflowWrap: "anywhere",
    margin: 0,
  },
  error: { color: tokens.colorPaletteRedForeground1, margin: 0 },
  action: { justifySelf: "start", marginTop: tokens.spacingVerticalS },
});

function describeSampleInstallOutcome(
  outcome: SampleProjectInstallResult["outcome"],
): string {
  return outcome === "installed"
    ? "Sample Project installed"
    : "Sample Project was already installed";
}

type InstallFailure = { message: string; unconfirmed: boolean };

function describeInstallFailure(error: unknown, earlierUnconfirmed = false): InstallFailure {
  const refused = typeof error === "object" && error !== null &&
    "code" in error && error.code === "sample_project_unavailable";
  // A refused retry can mean Beacon could not verify an existing installation.
  // It says nothing about a previous attempt whose reply never arrived.
  if (refused && !earlierUnconfirmed) {
    return { message: "Beacon refused the Sample Project installation. No Project was published.", unconfirmed: false };
  }
  const unknown = "Beacon could not confirm whether the Sample Project was installed. Open Briefing, then return to Projects to check its status.";
  return { message: refused ? "Beacon refused the retry. " + unknown : unknown, unconfirmed: true };
}

// The card can unmount while the operator visits Create or Briefing. The
// outstanding installation belongs to its Workspace until the reply arrives.
export function useSampleInstallation(
  workspaceId: string | null,
  onSettled: (id: string, outcome: SampleProjectInstallResult["outcome"] | null) => boolean,
  onRecovered: (workspaceId: string, projectId: string) => void,
) {
  const active = useRef(new Set<string>());
  // A new visit clears old feedback. It must still reconcile the list if a
  // fresh status confirms an installation whose reply was lost.
  const awaitingConfirmation = useRef(new Map<string, InstallFailure>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [refresh, setRefresh] = useState<{
    workspaceId: string;
    outcome: SampleProjectInstallResult["outcome"] | null;
  } | null>(null);

  const [failure, setFailure] = useState<{ workspaceId: string; message: string } | null>(null);
  useEffect(() => setFailure(null), [workspaceId]);

  function begin() {
    if (!workspaceId || active.current.has(workspaceId)) return false;
    if (!awaitingConfirmation.current.get(workspaceId)?.unconfirmed) setFailure(null);
    active.current.add(workspaceId);
    setPending(new Set(active.current));
    return true;
  }

  function finish(
    outcome: SampleProjectInstallResult["outcome"] | null,
    mounted: boolean,
    error: unknown,
  ) {
    if (!workspaceId) return;
    active.current.delete(workspaceId);
    setPending(new Set(active.current));
    const current = onSettled(workspaceId, outcome);
    if (outcome === null) {
      const failure = describeInstallFailure(error, awaitingConfirmation.current.get(workspaceId)?.unconfirmed);
      awaitingConfirmation.current.set(workspaceId, failure);
      if (current) setFailure({ workspaceId, message: failure.message });
    } else {
      awaitingConfirmation.current.delete(workspaceId);
      if (current) setFailure(null);
      if (!mounted) setRefresh({ workspaceId, outcome: current ? outcome : null });
    }
  }

  return {
    begin,
    finish,
    // An empty result can answer only a loss already known when the read
    // began. An older read cannot rule out a later installation or retry.
    watchAvailability() {
      if (!workspaceId || active.current.has(workspaceId)) return;
      const loss = awaitingConfirmation.current.get(workspaceId);
      if (!loss?.unconfirmed) return;
      return () => {
        if (active.current.has(workspaceId) || awaitingConfirmation.current.get(workspaceId) !== loss) return false;
        awaitingConfirmation.current.delete(workspaceId);
        if (failure?.workspaceId !== workspaceId) return false;
        setFailure(null);
        return true;
      };
    },
    recover(installation: SampleProjectInstallResult["installation"]) {
      if (installation.workspaceId !== workspaceId || !awaitingConfirmation.current.delete(workspaceId)) return;
      setFailure(null);
      onRecovered(workspaceId, installation.projectId);
    },
    failure: failure?.workspaceId === workspaceId ? failure.message : "",
    pending: workspaceId !== null && pending.has(workspaceId),
    refresh: refresh?.workspaceId === workspaceId ? refresh : null,
  };
}

export type SampleInstallation = ReturnType<typeof useSampleInstallation>;

export function SampleProject({
  onInstalled,
  installationState,
}: {
  onInstalled?: (projectId: string) => void;
  installationState?: SampleInstallation;
}) {
  const classes = useStyles();
  const [status, setStatus] = useState<SampleProjectStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InstallFailure | null>(null);
  const [resultMessage, setResultMessage] = useState("");
  const mountedRef = useRef(true);
  const refresh = installationState?.refresh;
  const lastRefresh = useRef(refresh);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const isRefresh = lastRefresh.current !== refresh;
    lastRefresh.current = refresh;
    const outcomeForRefresh = refresh?.outcome ?? null;
    if (isRefresh) {
      setStatus(null);
      setError(null);
      setResultMessage("");
    }
    const resolveAvailable = installationState?.watchAvailability();
    void loadSampleProjectStatus().then(
      (loaded) => {
        if (!active) return;
        setStatus(loaded);
        if (loaded.state === "available" && resolveAvailable?.()) {
          setResultMessage("The latest check found no Sample Project installation in this Workspace.");
        }
        if (isRefresh && loaded.state === "installed" && outcomeForRefresh !== null) {
          setResultMessage(describeSampleInstallOutcome(outcomeForRefresh));
        }
      },
      () => {
        if (active) setError({ message: "Beacon could not verify Sample Project status.", unconfirmed: false });
      },
    );
    return () => {
      active = false;
    };
  }, [refresh]);

  async function install() {
    if (busy || (installationState && !installationState.begin())) return;
    let outcome: SampleProjectInstallResult["outcome"] | null = null;
    let failure: unknown;
    setBusy(true);
    if (!error?.unconfirmed) setError(null);
    setResultMessage("");
    try {
      const result = await installSampleProject();
      outcome = result.outcome;
      if (mountedRef.current) {
        setError(null);
        setStatus({ state: "installed", installation: result.installation });
        setResultMessage(describeSampleInstallOutcome(result.outcome));
      }
      onInstalled?.(result.installation.projectId);
    } catch (reason) {
      failure = reason;
      if (mountedRef.current && !installationState) setError(describeInstallFailure(reason, error?.unconfirmed));
    } finally {
      installationState?.finish(outcome, mountedRef.current, failure);
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  const failure = error?.message || (status?.state === "available" && installationState?.failure);
  const installation = status?.state === "installed" ? status.installation : null;
  useEffect(() => {
    // Either the status read or the lost reply can arrive first. Once status
    // confirms the Project exists, consume this uncertainty just once.
    if (installation) installationState?.recover(installation);
  }, [installation, installationState]);
  return (
    <section className={classes.card} aria-labelledby="sample-project-heading">
      <p className={classes.eyebrow}>Optional local proving project</p>
      <h2 id="sample-project-heading" className={classes.heading}>
        Sample Project
      </h2>
      {!installation && (
        <p className={classes.body}>
          Install Beacon&apos;s private bundled Rust task tracker. Setup starts no Run, model, network request, or
          execution, and it never opens one of your repositories.
        </p>
      )}
      {status === null && !error && <p role="status">Checking Sample Project status</p>}
      {status?.state === "available" && (
        <>
          <p className={classes.body}>
            Creates one Supervised Project and two real declared checks. You remain in control of every later action.
          </p>
          <p className={classes.details}>
            Bundle v{status.bundleVersion} · {status.bundleDigest.algorithm} {status.bundleDigest.value}
          </p>
          {installationState?.pending && !busy && <p role="status">Installing Sample Project</p>}
          <Button
            className={classes.action}
            appearance="primary"
            disabled={busy || installationState?.pending}
            onClick={() => void install()}
          >
            {busy ? "Installing Sample Project" : "Install Sample Project"}
          </Button>
        </>
      )}
      {installation && (
        <>
          <p className={classes.body}>
            Installed as a Supervised Project with two declared checks. Installation itself ran neither check.
          </p>
          <p className={classes.details}>Revision {installation.baseRevision}</p>
        </>
      )}
      {resultMessage && <p role="status">{resultMessage}</p>}
      {failure && (
        <p className={classes.error} role="alert">
          {failure}
        </p>
      )}
    </section>
  );
}
