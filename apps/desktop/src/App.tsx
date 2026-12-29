import {
  Button,
  Checkbox,
  Field,
  FluentProvider,
  Input,
  makeStyles,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

import { LiveDataEncryptionStatus } from "./LiveDataEncryption";

import {
  BriefingReceipts,
  type RecentReceiptFreshness,
} from "./BriefingReceipts";

import {
  acceptStarterOrganization,
  activateLocalModel,
  activateResident,
  type AuthenticationCapabilities,
  type BeaconCapability,
  type BeaconCapabilityDescriptor,
  type DesktopSessionStatus,
  beginLocalPasswordSetup,
  clearResidentConfiguration,
  completeLocalOperatorSetup,
  configureResident,
  createProject,
  admitMission,
  formTeam,
  deactivateLocalModel,
  discoverLocalModels,
  describeLocalAccountError,
  isPreflightUnavailable,
  failedReadReport,
  discardStarterOrganization,
  loadAuthenticationCapabilities,
  inspectLocalModel,
  type LiveDataEncryptionReport,
  liveDataEncryptionStatus,
  loadLocalModelActivations,
  loadMissions,
  loadPlatformSessionMonitorStatus,
  loadProject,
  loadProjectCharterHistory,
  loadProjectPolicy,
  loadProjectPolicyHistory,
  loadProjectRepository,
  recentReceipts as readRecentReceipts,
  type RecentReceiptPage,
  preflightProjectChecks,
  loadProjectRepositoryHistory,
  loadResidentCapabilityCatalog,
  loadResidentConfigurations,
  loadResidents,
  loadSessionPolicy,
  loadSessionStatus,
  loadStarterOrganization,
  loadTeams,
  lockLocalSession,
  type PlatformSessionMonitorStatus,
  type LocalModelDiscoveryReport,
  type LocalModelActivation,
  type LocalModelActivationReview,
  type ProviderFeature,
  type ProjectCharter,
  type ProjectCharterDraft,
  type ProjectDraft,
  type ProjectPolicy,
  type ProjectPolicyDraft,
  type PreflightReceipt,
  type ProjectRepository,
  type RepositoryDraft,
  type ProjectView,
  type MissionDraft,
  type MissionView,
  type TeamDraft,
  type TeamView,
  recordLocalOperatorActivity,
  reactivateResident,
  recoverLocalOperatorAccount,
  reviseProjectCharter,
  publishProjectPolicy,
  bindProjectRepository,
  retireResident,
  setLocalSessionTimeout,
  signInWithLocalPassword,
  suspendResident,
  type StarterOrganizationView,
  type ResidentAgentView,
  type ResidentConfiguration,
  type StarterResidentDraft,
  type StarterRole,
} from "./session";
import { LocalModels } from "./LocalModels";
import {
  parseObjectLink,
  routeObjectLink,
  type LinkContext,
  type LinkOutcome,
  type ObjectLink,
} from "./objectLinks";
import { useObjectLinkField } from "./useObjectLinkField";
import { belongsToProject, useProjectPreflight } from "./useProjectPreflight";
import { ProjectsWorkspace } from "./Projects";
import { useProjectPortfolio } from "./useProjectPortfolio";
import { useSampleInstallation } from "./SampleProject";
import {
  type ActionErrorOwner,
  type EditorOperation,
  unconfirmedSaveMessage,
  useActionFeedback,
} from "./useActionFeedback";
import { charterEditor, missionEditor, policyEditor, repositoryEditor, teamEditor } from "./projectDrafts";
import { useProjectEditor } from "./useProjectEditor";
import { ResidentConfigurations } from "./ResidentConfigurations";
import { darkTheme, lightTheme } from "./theme";

const applications = ["Briefing", "Projects", "Conversations", "Knowledge", "Software"] as const;
type Application = (typeof applications)[number];
const availableApplications = new Set<Application>(["Briefing", "Projects"]);
const themeChoices = [
  { value: "light", label: "Light", accessibleLabel: "Use light theme" },
  { value: "dark", label: "Dark", accessibleLabel: "Use dark theme" },
  { value: "system", label: "System", accessibleLabel: "Follow system theme" },
] as const;

type ThemeChoice = (typeof themeChoices)[number]["value"];
type SessionViewState = "loading" | "ready" | "error";
type PreflightSignalToken = {
  workspaceId: string | null;
  lockEpoch: number;
};
type ProjectNavigationChoice =
  | { origin: "portfolio"; projectId: string }
  | { origin: "receipt"; projectId: string }
  | {
      origin: "link";
      projectId: string;
      linkEpoch: number;
      linkKind: "project" | "mission";
    };
type PendingLinkPhase = "idle" | "waiting_prerequisite" | "in_flight";
type PendingProjectCreation = {
  attemptId: number;
  composerSessionId: number;
  workspaceId: string;
  lockEpoch: number;
  foregroundEpoch: number;
  selectionSuperseded: boolean;
  refusalSuperseded: boolean;
};
function isPrerequisiteWaitOutcome(
  outcome: LinkOutcome,
): outcome is
  | Extract<LinkOutcome, { outcome: "awaitSetup" | "awaitUnlock" }>
  | { outcome: "notLoaded"; awaiting: "workspace" | "projects" } {
  return (
    outcome.outcome === "awaitSetup" ||
    outcome.outcome === "awaitUnlock" ||
    (outcome.outcome === "notLoaded" &&
      (outcome.awaiting === "workspace" || outcome.awaiting === "projects"))
  );
}

function mergeRecentReceiptFreshness(
  current: RecentReceiptFreshness,
  next: Exclude<RecentReceiptFreshness, "current">,
): Exclude<RecentReceiptFreshness, "current"> {
  if (current === "receipts_may_have_changed" || next === "receipts_may_have_changed") {
    return "receipts_may_have_changed";
  }
  if (current === "preflight_unknown" || next === "preflight_unknown") {
    return "preflight_unknown";
  }
  return "preflight_recorded";
}

const useStyles = makeStyles({
  provider: {
    minHeight: "100dvh",
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground1,
  },
  shell: {
    minHeight: "100dvh",
    display: "grid",
    gridTemplateColumns: "220px minmax(0, 1fr) 280px",
  },
  rail: {
    display: "flex",
    flexDirection: "column",
    rowGap: tokens.spacingVerticalXS,
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.borderRight(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalXXL, tokens.spacingHorizontalL),
  },
  brand: {
    fontSize: tokens.fontSizeBase500,
    fontWeight: tokens.fontWeightSemibold,
    marginBottom: tokens.spacingVerticalXXL,
  },
  navigationButton: { justifyContent: "flex-start" },
  main: {
    display: "grid",
    alignContent: "center",
    minWidth: 0,
    ...shorthands.padding(tokens.spacingVerticalXXXL, tokens.spacingHorizontalXXXL),
  },
  attention: {
    width: "min(100%, 640px)",
    ...shorthands.borderLeft("4px", "solid", tokens.colorBrandBackground),
    paddingLeft: tokens.spacingHorizontalXXL,
  },
  heading: {
    fontSize: tokens.fontSizeHero800,
    lineHeight: tokens.lineHeightHero800,
    letterSpacing: "-0.03em",
    marginTop: 0,
    marginBottom: tokens.spacingVerticalL,
  },
  body: {
    maxWidth: "58ch",
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
  },
  methodNotice: {
    marginTop: tokens.spacingVerticalL,
    marginBottom: tokens.spacingVerticalL,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground3,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
  form: {
    display: "grid",
    rowGap: tokens.spacingVerticalM,
    maxWidth: "420px",
    marginTop: tokens.spacingVerticalL,
  },
  actions: {
    display: "flex",
    columnGap: tokens.spacingHorizontalS,
    alignItems: "center",
    marginTop: tokens.spacingVerticalS,
  },
  recoveryKey: {
    display: "block",
    fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace",
    fontSize: tokens.fontSizeBase400,
    letterSpacing: "0.04em",
    overflowWrap: "anywhere",
    userSelect: "all",
    marginTop: tokens.spacingVerticalL,
    marginBottom: tokens.spacingVerticalL,
    ...shorthands.padding(tokens.spacingVerticalL, tokens.spacingHorizontalL),
    backgroundColor: tokens.colorNeutralBackground3,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
  actionError: { color: tokens.colorPaletteRedForeground1 },
  inspector: {
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.borderLeft(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.padding(tokens.spacingVerticalXXL, tokens.spacingHorizontalL),
  },
  inspectorHeading: { fontSize: tokens.fontSizeBase400, marginTop: 0 },
  status: { color: tokens.colorNeutralForeground2 },
  themeHeading: {
    fontSize: tokens.fontSizeBase300,
    marginTop: tokens.spacingVerticalXXL,
    marginBottom: tokens.spacingVerticalS,
  },
  themeControls: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    columnGap: tokens.spacingHorizontalXS,
  },
  settingsForm: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    marginTop: tokens.spacingVerticalS,
  },
  monitorWarning: { color: tokens.colorPaletteDarkOrangeForeground1 },
  starterSection: { width: "min(100%, 760px)" },
  staffing: {
    display: "grid",
    rowGap: tokens.spacingVerticalXS,
    ...shorthands.borderLeft("3px", "solid", tokens.colorBrandStroke1),
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground1,
  },
  staffingHeading: { margin: 0, fontSize: tokens.fontSizeBase400 },
  roster: {
    display: "grid",
    marginTop: tokens.spacingVerticalM,
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  rosterRow: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) minmax(200px, 0.8fr)",
    columnGap: tokens.spacingHorizontalXXL,
    rowGap: tokens.spacingVerticalS,
    alignItems: "center",
    ...shorthands.padding(tokens.spacingVerticalS, 0),
    ...shorthands.borderBottom(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  roleSummary: { display: "grid", rowGap: tokens.spacingVerticalXS },
  roleDescription: { color: tokens.colorNeutralForeground2, margin: 0 },
  rosterField: { minWidth: 0 },
  briefingList: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    marginTop: tokens.spacingVerticalL,
    marginBottom: tokens.spacingVerticalL,
    paddingLeft: tokens.spacingHorizontalXXL,
  },
  residentRow: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
    alignItems: "center",
  },
  residentSummary: { display: "grid", rowGap: tokens.spacingVerticalXXS },
  residentActions: { display: "flex", columnGap: tokens.spacingHorizontalXS },
  lifecycleStatus: { color: tokens.colorNeutralForeground2 },
  retirementConfirm: {
    marginTop: tokens.spacingVerticalL,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorPaletteRedBorder1),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
});

/** What Briefing asks the daemon to walk. The daemon clamps and reports what
 *  it applied; this is a request, not a bound. */
const RECENT_RECEIPT_RUN_WINDOW = 50;

// An acknowledgement pins the one-time decision even when the roster read fails.
type StarterRecovery = "unknown" | "decided" | StarterOrganizationView;

function matchesStarterRoster(
  organization: StarterOrganizationView,
  roster: StarterOrganizationView["residents"] | ResidentAgentView[],
) {
  return (
    roster.length === organization.residents.length &&
    new Set(roster.map((row) => row.id)).size === roster.length &&
    organization.residents.every((saved) => roster.some((row) =>
      saved.id === row.id && saved.role === row.role && saved.displayName === row.displayName
    ))
  );
}

export function App() {
  const classes = useStyles();
  const mainContentRef = useRef<HTMLElement>(null);
  const [viewState, setViewState] = useState<SessionViewState>("loading");
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [session, setSession] = useState<DesktopSessionStatus | null>(null);
  const [foregroundVerified, setForegroundVerified] = useState(false);
  const foregroundEpoch = useRef(0);
  const foregroundEligible = useRef(true);
  const [capabilities, setCapabilities] = useState<AuthenticationCapabilities | null>(null);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [replacementKey, setReplacementKey] = useState("");
  const [busy, setBusy] = useState(false);
  const {
    actionError, projectNotes, creationErrorAttempt, briefingErrors, briefingNavigation,
    beginFeedback, clearActionErrorIf, clearPageFeedback, transitionEditor,
  } = useActionFeedback();
  const [timeoutMinutes, setTimeoutMinutes] = useState("30");
  const [platformMonitor, setPlatformMonitor] =
    useState<PlatformSessionMonitorStatus | null>(null);
  const [starterOrganization, setStarterOrganization] =
    useState<StarterOrganizationView | null>(null);
  const [starterRecovery, setStarterRecovery] = useState<StarterRecovery | null>(null);
  const [residents, setResidents] = useState<ResidentAgentView[] | null>(null);
  const [activeApplication, setActiveApplication] = useState<Application>("Briefing");
  const linkField = useObjectLinkField();
  const [pendingObjectLink, setPendingObjectLink] = useState<ObjectLink | null>(null);
  const pendingObjectLinkRef = useRef<ObjectLink | null>(null);
  const objectLinkEpoch = useRef(0);
  // A route can finish after the Operator moves to another field. Keep this single-use
  // focus request separate from the persistent current-Mission marker.
  const missionJump = useRef<{
    epoch: number;
    origin: Element | null;
    input: string;
    resolved: string | null;
  } | null>(null);
  const openingLinkedProject = useRef("");
  const activeWorkspaceIdRef = useRef<string | null>(null);
  // Synchronous owner of the latest operator Project/navigation choice. Kept strictly separate
  // from `projectSelectionEpoch` (adopted selection) so any superseding choice, rail switch,
  // close, create mode, concealment, lock, or Workspace change immediately retires in-flight
  // opens and errors without discarding the currently adopted Project when a newer switch fails.
  const projectNavigation = useRef({
    attemptId: 0,
    inFlightAttemptId: null as number | null,
    openActionEpoch: null as number | null,
    linkPhase: "idle" as PendingLinkPhase,
  });
  const [linkedMissionId, setLinkedMissionId] = useState<string | null>(null);
  const projectComposerSession = useRef(0);
  const projectDraftRevision = useRef(0);
  const [createdProjectName, setCreatedProjectName] = useState<string | null>(null);
  const activeProjectComposerSession = useRef<number | null>(null);
  const [projectComposerSessionId, setProjectComposerSessionId] = useState<number | null>(null);
  const projectCreationAttempt = useRef(0);
  const pendingProjectCreations = useRef<Map<number, PendingProjectCreation>>(new Map());
  const [submittingProjectComposerIds, setSubmittingProjectComposerIds] = useState<
    readonly number[]
  >([]);
  const [selectedProject, setSelectedProject] = useState<ProjectView | null>(null);
  const [projectSelectionVersion, setProjectSelectionVersion] = useState(0);
  const [charterHistory, setCharterHistory] = useState<ProjectCharter[] | null>(null);
  const [projectPolicy, setProjectPolicy] = useState<ProjectPolicy | null>(null);
  const [projectPolicyHistory, setProjectPolicyHistory] = useState<ProjectPolicy[] | null>(null);
  const [projectRepository, setProjectRepository] = useState<ProjectRepository | null>(null);
  const preflight = useProjectPreflight(selectedProject, projectRepository);
  // Which adopted Project selection is currently open. Kept separate from individual preflight
  // generations so starting or retiring a preflight on the same Project does not change selection
  // identity, whereas adopting a Project (including re-opening the same one), leaving it, creating
  // a new Project, concealing/locking, or changing Workspaces retires in-flight Project writes.
  const projectSelectionEpoch = useRef(0);
  const displayedCharterRevision = useRef<number | null>(null);
  const displayedBinding = useRef<Pick<ProjectRepository, "revision" | "charterRevision"> | null>(null);
  const latestCharterAttempt = useRef(0);
  const adoptedCharterAttempt = useRef(0);
  const latestBindingAttempt = useRef(0);
  const adoptedBindingAttempt = useRef(0);
  // Which `runAction` invocation currently owns `busy`, so an abandoned earlier action cannot
  // release `busy` while a newer action is still in flight.
  const actionRunEpoch = useRef(0);
  const preflightActionEpoch = useRef<number | null>(null);
  const [projectRepositoryHistory, setProjectRepositoryHistory] = useState<
    ProjectRepository[] | null
  >(null);
  const [teams, setTeams] = useState<TeamView[] | null>(null);
  const [missions, setMissions] = useState<MissionView[] | null>(null);
  const [missionsProjectId, setMissionsProjectId] = useState<string | null>(null);
  // The Teams+Missions bundle's own failure text, and the operator's explicit retry counter. The
  // counter is a dependency of that read's effect and is bumped by the Retry control and nothing
  // else -- no timer, no poll, no automatic loop.
  const [projectReadFailure, setProjectReadFailure] = useState("");
  const [projectReadAttempt, setProjectReadAttempt] = useState(0);
  const [projectComposerOpen, setProjectComposerOpen] = useState(false);

  function clearTransientFeedback(next?: ActionErrorOwner | (() => ActionErrorOwner)) {
    clearPageFeedback(editor.form !== null || projectComposerOpen, next);
  }

  const [localModelDiscovery, setLocalModelDiscovery] =
    useState<LocalModelDiscoveryReport | null>(null);
  const [localModelActivations, setLocalModelActivations] =
    useState<LocalModelActivation[] | null>(null);
  const [localModelReview, setLocalModelReview] =
    useState<LocalModelActivationReview | null>(null);
  const [discoveringLocalModels, setDiscoveringLocalModels] = useState(false);
  const localModelDiscoveryEpoch = useRef(0);
  const [recentReceiptPage, setRecentReceiptPage] = useState<RecentReceiptPage | null>(null);
  const [recentReceiptFreshness, setRecentReceiptFreshness] =
    useState<RecentReceiptFreshness>("current");
  const [loadingRecentReceipts, setLoadingRecentReceipts] = useState(false);
  const [recentReceiptFailure, setRecentReceiptFailure] = useState("");
  const [workspaceVerifiedForReceipts, setWorkspaceVerifiedForReceipts] = useState(false);
  // Explicit owner for Recent Receipts freshness and ordering across conceal/refocus, real locks,
  // Workspace changes, and delayed preflight settlements.
  const receiptSignal = useRef({
    readEpoch: 0,
    lockEpoch: 0,
    sessionWasUnlocked: false,
    unlocked: false,
    workspaceId: null as string | null,
    lastWorkspaceId: null as string | null,
    readingStartedInView: false,
  });
  const [liveDataEncryption, setLiveDataEncryption] =
    useState<LiveDataEncryptionReport | null>(null);
  const [recheckingLiveDataEncryption, setRecheckingLiveDataEncryption] = useState(false);
  const liveDataEncryptionEpoch = useRef(0);
  const [residentCapabilityCatalog, setResidentCapabilityCatalog] =
    useState<BeaconCapabilityDescriptor[] | null>(null);
  const [residentConfigurations, setResidentConfigurations] =
    useState<ResidentConfiguration[] | null>(null);
  const [loadingResidentConfigurations, setLoadingResidentConfigurations] = useState(false);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>("light");
  const [systemPrefersDark, setSystemPrefersDark] = useState(
    () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const resolvedTheme =
    themeChoice === "system" ? (systemPrefersDark ? "dark" : "light") : themeChoice;
  const sessionUnlocked = session?.phase === "unlocked";
  const unlocked = sessionUnlocked && foregroundVerified;
  const projectComposerBusy =
    projectComposerOpen &&
    projectComposerSessionId !== null &&
    submittingProjectComposerIds.includes(projectComposerSessionId);
  const verifiedWorkspace =
    unlocked && workspaceVerifiedForReceipts ? (starterOrganization?.workspaceId ?? null) : null;
  activeWorkspaceIdRef.current = verifiedWorkspace;
  const editor = useProjectEditor(
    transitionEditor,
    activeApplication === "Projects" ? verifiedWorkspace : null,
    busy,
  );
  const portfolio = useProjectPortfolio(
    activeApplication === "Projects" && starterOrganization?.decision !== "proposed"
      ? verifiedWorkspace
      : null,
    activeWorkspaceIdRef,
  );
  const {
    projects,
    workspaceId: projectsWorkspaceId,
    failure: projectsListFailure,
    setFailure: setProjectsListFailure,
  } = portfolio;
  const sampleLockEpoch = receiptSignal.current.lockEpoch;
  const sampleInstallation = useSampleInstallation(verifiedWorkspace, (workspaceId, outcome) => {
    if (!isVerifiedCurrentWorkspace(workspaceId)) return false;
    if (outcome !== null) portfolio.refresh(workspaceId);
    return receiptSignal.current.lockEpoch === sampleLockEpoch;
  }, portfolio.confirmSample);

  function openProjectComposer() {
    setCreatedProjectName(null);
    const nextSession = ++projectComposerSession.current;
    activeProjectComposerSession.current = nextSession;
    setProjectComposerSessionId(nextSession);
    setProjectComposerOpen(true);
  }

  function closeProjectComposer() {
    clearActionErrorIf((owner) => owner.kind === "project" && owner.surface === "creation");
    setCreatedProjectName(null);
    activeProjectComposerSession.current = null;
    setProjectComposerSessionId(null);
    setProjectComposerOpen(false);
  }

  function supersedePendingProjectCreations() {
    for (const pending of pendingProjectCreations.current.values()) {
      pending.selectionSuperseded = true;
      pending.refusalSuperseded = true;
    }
  }

  function supersedePendingProjectCreationSelection() {
    for (const pending of pendingProjectCreations.current.values()) {
      pending.selectionSuperseded = true;
    }
  }

  function updatePendingObjectLink(next: ObjectLink | null) {
    pendingObjectLinkRef.current = next;
    setPendingObjectLink(next);
  }

  function cancelPendingObjectLink() {
    missionJump.current = null;
    const currentEpoch = objectLinkEpoch.current;
    objectLinkEpoch.current += 1;
    openingLinkedProject.current = "";
    projectNavigation.current.linkPhase = "idle";
    updatePendingObjectLink(null);
    linkField.leave(currentEpoch);
  }

  function retirePendingNavigation(options?: {
    cancelPendingLink?: boolean;
    preserveUnstartedLink?: boolean;
  }) {
    projectNavigation.current.attemptId += 1;
    projectNavigation.current.inFlightAttemptId = null;
    if (
      projectNavigation.current.openActionEpoch !== null &&
      actionRunEpoch.current === projectNavigation.current.openActionEpoch
    ) {
      actionRunEpoch.current += 1;
      setBusy(false);
    }
    projectNavigation.current.openActionEpoch = null;
    const shouldCancelLink =
      options?.cancelPendingLink === true ||
      (options?.preserveUnstartedLink === true &&
        projectNavigation.current.linkPhase !== "waiting_prerequisite");
    if (shouldCancelLink) {
      cancelPendingObjectLink();
    } else {
      openingLinkedProject.current = "";
    }
  }

  function isVerifiedCurrentWorkspace(expectedWorkspaceId: string): boolean {
    return (
      receiptSignal.current.unlocked &&
      foregroundEligible.current &&
      document.visibilityState !== "hidden" &&
      activeWorkspaceIdRef.current !== null &&
      activeWorkspaceIdRef.current === expectedWorkspaceId
    );
  }

  function linkContext(): LinkContext {
    const phase =
      session?.phase === "unlocked" && !foregroundVerified ? "locked" : (session?.phase ?? "locked");
    const workspaceId =
      unlocked && workspaceVerifiedForReceipts ? (starterOrganization?.workspaceId ?? null) : null;
    return {
      phase,
      workspaceId,
      projects:
        workspaceId !== null && projects !== null && projectsWorkspaceId === workspaceId
          ? { workspaceId: projectsWorkspaceId, items: projects }
          : null,
      missions:
        workspaceId !== null &&
        selectedProject !== null &&
        selectedProject.workspaceId === workspaceId &&
        missions !== null &&
        missionsProjectId === selectedProject.id
          ? { projectId: missionsProjectId, items: missions }
          : null,
    };
  }

  // Run after the named article has mounted, including a repeat of the same link.
  // A stale marker alone (for instance, after a refusal) never requests a jump.
  useLayoutEffect(() => {
    if (pendingObjectLink !== null) return;
    const jump = missionJump.current;
    missionJump.current = null;
    if (
      !jump?.resolved ||
      jump.epoch !== objectLinkEpoch.current ||
      jump.resolved !== linkedMissionId ||
      jump.input !== linkField.input ||
      jump.origin !== document.activeElement ||
      !unlocked
    ) return;
    const card = document.getElementById(`mission-${jump.resolved}`);
    if (card?.getAttribute("aria-current") !== "true" || !mainContentRef.current?.contains(card)) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView?.({ block: "start" });
  }, [pendingObjectLink, linkedMissionId, linkField.input, unlocked]);

  function submitObjectLink(event: FormEvent) {
    event.preventDefault();
    const link = parseObjectLink(linkField.input.trim());
    const nextEpoch = ++objectLinkEpoch.current;
    missionJump.current = link.kind === "mission" && unlocked
      ? { epoch: nextEpoch, origin: document.activeElement, input: linkField.input, resolved: null }
      : null;
    openingLinkedProject.current = "";
    retirePendingNavigation({ cancelPendingLink: false });
    const outcome = routeObjectLink(link, linkContext());
    if (
      outcome.outcome === "malformed" ||
      outcome.outcome === "otherWorkspace" ||
      outcome.outcome === "absent" ||
      outcome.outcome === "wrongScope"
    ) {
      projectNavigation.current.linkPhase = "idle";
      updatePendingObjectLink(null);
      linkField.show(describeObjectLinkOutcome(outcome), { kind: "refusal", epoch: nextEpoch });
      return;
    }
    if (isPrerequisiteWaitOutcome(outcome)) {
      supersedePendingProjectCreationSelection();
    } else {
      supersedePendingProjectCreations();
    }
    const waitingForOpenProjectMissions =
      outcome.outcome === "notLoaded" &&
      outcome.awaiting === "missions" &&
      link.kind === "mission" &&
      selectedProject !== null &&
      selectedProject.id === link.projectId &&
      selectedProject.workspaceId === activeWorkspaceIdRef.current;
    projectNavigation.current.linkPhase =
      isPrerequisiteWaitOutcome(outcome) || waitingForOpenProjectMissions
        ? "waiting_prerequisite"
        : "in_flight";
    updatePendingObjectLink(link);
    linkField.show(describeObjectLinkOutcome(outcome), { kind: "pending", epoch: nextEpoch });
    if (
      outcome.outcome === "notLoaded" &&
      outcome.awaiting === "projects" &&
      activeApplication === "Projects" &&
      projects === null &&
      portfolio.failed
    ) {
      portfolio.retry();
    }
  }

  useEffect(() => {
    if (pendingObjectLink === null) return;
    const linkEpoch = objectLinkEpoch.current;
    const outcome = routeObjectLink(pendingObjectLink, linkContext());

    if (isPrerequisiteWaitOutcome(outcome)) {
      if (projectNavigation.current.linkPhase !== "in_flight") {
        projectNavigation.current.linkPhase = "waiting_prerequisite";
      }
      linkField.show(describeObjectLinkOutcome(outcome), { kind: "pending", epoch: linkEpoch });
      if (outcome.outcome === "notLoaded" && outcome.awaiting === "projects") {
        setActiveApplication("Projects");
      }
      return;
    }

    if (
      outcome.outcome === "malformed" ||
      outcome.outcome === "otherWorkspace" ||
      outcome.outcome === "absent" ||
      outcome.outcome === "wrongScope"
    ) {
      projectNavigation.current.linkPhase = "idle";
      if (outcome.outcome === "otherWorkspace") linkField.changeContext();
      linkField.refusePending(describeObjectLinkOutcome(outcome), linkEpoch);
      updatePendingObjectLink(null);
      return;
    }

    if (outcome.outcome === "notLoaded") {
      linkField.show(describeObjectLinkOutcome(outcome), { kind: "pending", epoch: linkEpoch });
      setActiveApplication("Projects");
      if (
        outcome.awaiting === "missions" &&
        pendingObjectLink.kind === "mission" &&
        selectedProject?.id !== pendingObjectLink.projectId
      ) {
        projectNavigation.current.linkPhase = "in_flight";
        openLinkedProject(pendingObjectLink.projectId, linkEpoch, "mission");
      }
      return;
    }

    if (outcome.link.kind === "briefing") {
      projectNavigation.current.linkPhase = "idle";
      editor.leaveProjects();
      clearTransientFeedback();
      supersedePendingProjectCreations();
      closeProjectComposer();
      setActiveApplication("Briefing");
      setLinkedMissionId(null);
      linkField.show("Opened Briefing from the Beacon link.", { kind: "destination", epoch: linkEpoch });
      updatePendingObjectLink(null);
      return;
    }

    setActiveApplication("Projects");
    if (selectedProject?.id !== outcome.link.projectId) {
      projectNavigation.current.linkPhase = "in_flight";
      linkField.show(describeObjectLinkOutcome(outcome), { kind: "pending", epoch: linkEpoch });
      openLinkedProject(outcome.link.projectId, linkEpoch, outcome.link.kind);
      return;
    }

    projectNavigation.current.linkPhase = "idle";
    if (outcome.link.kind === "mission") {
      if (missionJump.current?.epoch === linkEpoch) {
        missionJump.current.resolved = outcome.link.missionId;
      }
      setLinkedMissionId(outcome.link.missionId);
      linkField.show(
        "Opened the named Mission from the Beacon link.",
        { kind: "destination", epoch: linkEpoch },
      );
    } else {
      setLinkedMissionId(null);
      linkField.show(
        "Opened the named Project from the Beacon link.",
        { kind: "destination", epoch: linkEpoch },
      );
    }
    updatePendingObjectLink(null);
  }, [
    foregroundVerified,
    missions,
    missionsProjectId,
    pendingObjectLink,
    projects,
    projectsWorkspaceId,
    selectedProject?.id,
    selectedProject?.workspaceId,
    session?.phase,
    starterOrganization?.workspaceId,
    unlocked,
    workspaceVerifiedForReceipts,
  ]);

  function openLinkedProject(
    projectId: string,
    expectedEpoch: number,
    linkKind: "project" | "mission",
  ) {
    const requestKey = `${expectedEpoch}:${projectId}`;
    if (openingLinkedProject.current === requestKey) return;
    openingLinkedProject.current = requestKey;
    void openProjectChoice({
      origin: "link",
      projectId,
      linkEpoch: expectedEpoch,
      linkKind,
    });
  }

  // Briefing's Receipts already carry the Project id they were recorded against. Opening one is
  // routed through the single navigation owner with no extra Receipt request, no refresh, and no
  // delayed caller-side page switch: only a validated adoption of this current choice moves the
  // operator to Projects; a current refusal stays on Briefing with the error visible.
  function openProjectFromReceipt(projectId: string) {
    void openProjectChoice({ origin: "receipt", projectId });
  }

  function retirePreflight() {
    preflight.retire();
    if (
      preflightActionEpoch.current !== null &&
      actionRunEpoch.current === preflightActionEpoch.current
    ) {
      actionRunEpoch.current += 1;
      setBusy(false);
    }
    preflightActionEpoch.current = null;
  }

  function retireProjectSelection() {
    projectSelectionEpoch.current += 1;
    displayedCharterRevision.current = null;
    displayedBinding.current = null;
    adoptedCharterAttempt.current = 0;
    adoptedBindingAttempt.current = 0;
    // A refused open is feedback about the requested destination. It can
    // survive All Projects, unlike the previous selection's work.
    clearActionErrorIf((owner) => owner.kind === "project" &&
      owner.surface !== "selection" && owner.surface !== "creation");
    editor.close();
    retirePreflight();
  }

  function clearRecentReceiptsView() {
    receiptSignal.current.readEpoch += 1;
    receiptSignal.current.readingStartedInView = false;
    setRecentReceiptPage(null);
    setRecentReceiptFreshness("current");
    setLoadingRecentReceipts(false);
    setRecentReceiptFailure("");
  }

  function markRecentReceiptsStale(freshness: Exclude<RecentReceiptFreshness, "current">) {
    receiptSignal.current.readEpoch += 1;
    setLoadingRecentReceipts(false);
    setRecentReceiptFailure("");
    setRecentReceiptFreshness((current) => mergeRecentReceiptFreshness(current, freshness));
  }

  function settlePreflightSignal(
    token: PreflightSignalToken,
    outcome: "recorded" | "unknown",
  ) {
    const signal = receiptSignal.current;
    if (
      !signal.unlocked ||
      signal.workspaceId === null ||
      signal.workspaceId !== token.workspaceId
    ) {
      return;
    }
    const crossedRealLock = signal.lockEpoch !== token.lockEpoch;
    if (signal.readingStartedInView) {
      markRecentReceiptsStale(
        crossedRealLock
          ? "receipts_may_have_changed"
          : outcome === "recorded"
            ? "preflight_recorded"
            : "preflight_unknown",
      );
    }
  }

  function applyVerifiedSession(nextSession: DesktopSessionStatus, expectedEpoch: number) {
    setSession(nextSession);
    if (nextSession.phase !== "unlocked") {
      activeWorkspaceIdRef.current = null;
      setWorkspaceVerifiedForReceipts(false);
      retirePendingNavigation({ preserveUnstartedLink: true });
      supersedePendingProjectCreations();
      retireProjectSelection();
      setStarterOrganization(null);
      setResidents(null);
      portfolio.clear();
      setProjectsListFailure(null);
      setSelectedProject(null);
      setCharterHistory(null);
      setProjectPolicy(null);
      setProjectPolicyHistory(null);
      setProjectRepository(null);
      setProjectRepositoryHistory(null);
      setTeams(null);
      setMissions(null);
      setMissionsProjectId(null);
      closeProjectComposer();
      setActiveApplication("Briefing");
    }
    const nextForegroundVerified =
      nextSession.phase === "unlocked" &&
      foregroundEligible.current &&
      foregroundEpoch.current === expectedEpoch &&
      document.visibilityState !== "hidden";
    setForegroundVerified(nextForegroundVerified);
    if (nextForegroundVerified && pendingObjectLinkRef.current !== null) {
      const outcome = routeObjectLink(pendingObjectLinkRef.current, {
        phase: "unlocked",
        workspaceId: activeWorkspaceIdRef.current,
        projects: null,
        missions: null,
      });
      if (isPrerequisiteWaitOutcome(outcome)) {
        linkField.show(describeObjectLinkOutcome(outcome), { kind: "pending", epoch: objectLinkEpoch.current });
      }
    }
  }

  useEffect(() => {
    let active = true;
    const verificationEpoch = foregroundEpoch.current;
    setViewState("loading");
    Promise.all([loadSessionStatus(), loadAuthenticationCapabilities()]).then(
      ([nextSession, nextCapabilities]) => {
        if (!active) return;
        applyVerifiedSession(nextSession, verificationEpoch);
        setCapabilities(nextCapabilities);
        setViewState("ready");
      },
      () => {
        if (active) setViewState("error");
      },
    );
    return () => {
      active = false;
    };
  }, [sessionAttempt]);

  useEffect(() => {
    if (!unlocked) return;
    let active = true;
    setWorkspaceVerifiedForReceipts(false);
    setStarterOrganization(null);
    setResidents(null);
    portfolio.clear();
    setSelectedProject(null);
    setCharterHistory(null);
    setProjectPolicy(null);
    setProjectPolicyHistory(null);
    setProjectRepository(null);
    preflight.retire();
    setProjectRepositoryHistory(null);
    setTeams(null);
    setMissions(null);
    setMissionsProjectId(null);
    closeProjectComposer();
    editor.close();
    setActiveApplication("Briefing");
    Promise.all([
      loadSessionPolicy(),
      loadPlatformSessionMonitorStatus(),
      loadStarterOrganization(),
      loadResidents(),
    ]).then(
      ([policy, monitor, organization, loadedResidents]) => {
        if (!active) return;
        setTimeoutMinutes(String(policy.inactivityTimeoutMinutes));
        setPlatformMonitor(monitor);
        setStarterOrganization(organization);
        setWorkspaceVerifiedForReceipts(true);
        setResidents(loadedResidents);
        setProjectsListFailure((current) =>
          current !== null && current.workspaceId !== organization.workspaceId ? null : current,
        );
        const pending = pendingObjectLinkRef.current;
        if (
          pending !== null &&
          pending.kind !== "malformed" &&
          pending.workspaceId !== organization.workspaceId
        ) {
          const linkEpoch = objectLinkEpoch.current;
          projectNavigation.current.linkPhase = "idle";
          updatePendingObjectLink(null);
          linkField.changeContext();
          linkField.show(
            describeObjectLinkOutcome({
              outcome: "otherWorkspace",
              workspaceId: pending.workspaceId,
            }),
            { kind: "refusal", epoch: linkEpoch },
          );
        }
      },
      () => {
        if (!active) return;
        activeWorkspaceIdRef.current = null;
        setWorkspaceVerifiedForReceipts(false);
        retirePendingNavigation({ preserveUnstartedLink: true });
        supersedePendingProjectCreations();
        retireProjectSelection();
        setSession(null);
        setForegroundVerified(false);
        setStarterOrganization(null);
        setResidents(null);
        portfolio.clear();
        setProjectsListFailure(null);
        setSelectedProject(null);
        setCharterHistory(null);
        setProjectPolicy(null);
        setProjectPolicyHistory(null);
        setProjectRepository(null);
        setProjectRepositoryHistory(null);
        setTeams(null);
        setMissions(null);
        setMissionsProjectId(null);
        closeProjectComposer();
        setViewState("error");
      },
    );
    return () => {
      active = false;
    };
  }, [unlocked]);

  useEffect(() => {
    const signal = receiptSignal.current;
    if (sessionUnlocked) {
      signal.sessionWasUnlocked = true;
      return;
    }
    if (signal.sessionWasUnlocked) {
      signal.lockEpoch += 1;
      signal.sessionWasUnlocked = false;
    }
  }, [sessionUnlocked]);

  useEffect(() => {
    const signal = receiptSignal.current;
    if (!unlocked) {
      signal.unlocked = false;
      setStarterRecovery(null);
      signal.workspaceId = null;
      activeWorkspaceIdRef.current = null;
      setWorkspaceVerifiedForReceipts(false);
      retirePendingNavigation({ preserveUnstartedLink: true });
      supersedePendingProjectCreations();
      closeProjectComposer();
      actionRunEpoch.current += 1;
      preflightActionEpoch.current = null;
      setBusy(false);
      retireProjectSelection();
      portfolio.clear();
      clearRecentReceiptsView();
      return;
    }
    signal.unlocked = true;
    if (!workspaceVerifiedForReceipts || starterOrganization === null) {
      signal.workspaceId = null;
      return;
    }
    const nextWorkspaceId = starterOrganization.workspaceId;
    if (signal.lastWorkspaceId !== null && signal.lastWorkspaceId !== nextWorkspaceId) {
      linkField.changeContext();
      clearActionErrorIf((owner) => owner.kind === "project");
      retirePendingNavigation({ preserveUnstartedLink: true });
      supersedePendingProjectCreations();
      closeProjectComposer();
      retireProjectSelection();
      portfolio.clear();
      setProjectsListFailure((current) =>
        current !== null && current.workspaceId !== nextWorkspaceId ? null : current,
      );
      clearRecentReceiptsView();
    }
    signal.workspaceId = nextWorkspaceId;
    signal.lastWorkspaceId = nextWorkspaceId;
  }, [unlocked, workspaceVerifiedForReceipts, starterOrganization]);

  // Loaded once when the Workspace opens and re-read only on the explicit
  // control. Nothing polls, so nothing can move focus under a keyboard user.
  useEffect(() => {
    if (
      !unlocked ||
      !workspaceVerifiedForReceipts ||
      activeApplication !== "Briefing" ||
      !starterOrganization ||
      starterOrganization.decision === "proposed" ||
      recentReceiptFreshness !== "current" ||
      recentReceiptPage !== null ||
      loadingRecentReceipts ||
      recentReceiptFailure !== ""
    ) {
      return;
    }
    void loadRecentReceipts();
    // Same dependency shape as the Projects loader: this fires on the state it
    // reads, never on a timer.
  }, [
    activeApplication,
    loadingRecentReceipts,
    recentReceiptFailure,
    recentReceiptFreshness,
    recentReceiptPage,
    starterOrganization,
    unlocked,
    workspaceVerifiedForReceipts,
  ]);

  // The Installation's live-data encryption diagnostic. Read once the
  // Workspace opens and re-read only on an explicit recheck, so the warning
  // stays visible until the condition itself changes.
  useEffect(() => {
    if (!unlocked) return;
    const requestEpoch = ++liveDataEncryptionEpoch.current;
    void liveDataEncryptionStatus().then(
      (report) => {
        if (requestEpoch === liveDataEncryptionEpoch.current) {
          setLiveDataEncryption(report);
        }
      },
      // A swallowed failure left no status, no warning, no error and no
      // Recheck: the operator could not see that the diagnostic had failed,
      // and could not retry it. The warning ADR 0017 asks to stay visible
      // cannot stay visible if the first read decides silence.
      (error) => {
        if (requestEpoch === liveDataEncryptionEpoch.current) {
          // A REPORT, not a free-text line beside a missing one: the reason is
          // in the closed vocabulary and the original failure text is bounded,
          // flagged evidence. One rendering path, one shape, one bound.
          setLiveDataEncryption(failedReadReport(error, Date.now()));
        }
      },
    );
  }, [unlocked]);

  useEffect(() => {
    if (unlocked) return;
    localModelDiscoveryEpoch.current += 1;
    setLocalModelDiscovery(null);
    setLocalModelActivations(null);
    setLocalModelReview(null);
    setDiscoveringLocalModels(false);
    liveDataEncryptionEpoch.current += 1;
    setLiveDataEncryption(null);
    setRecheckingLiveDataEncryption(false);
    setResidentCapabilityCatalog(null);
    setResidentConfigurations(null);
    setLoadingResidentConfigurations(false);
  }, [unlocked]);

  useEffect(() => {
    if (
      !unlocked ||
      !workspaceVerifiedForReceipts ||
      activeApplication !== "Projects" ||
      !selectedProject
    ) {
      return;
    }
    let active = true;
    const selectionEpoch = projectSelectionEpoch.current;
    const loadedProjectId = selectedProject.id;
    // Teams are append-only. Snapshot the selection at request start so a
    // formation confirmed during this read may still arrive before its reply.
    const teamsAtStart = teams;
    // Adopting a Project already retired the last selection. Retrying a failed
    // read on this selection must not close a draft or drop a confirmed write.
    setMissionsProjectId(null);
    // This read's OWN failure, cleared at the start of every attempt. It is not the global action
    // error: that one belongs to whatever Command the operator last ran, and writing a failed
    // background read into it left both panels claiming to be loading while an unrelated banner
    // carried the only trace of what happened.
    setProjectReadFailure("");
    // Keep both retry controls unavailable until the pair settles, even when
    // one request fails early. Apply the same selection guard to either result.
    void Promise.allSettled([loadTeams(loadedProjectId), loadMissions(loadedProjectId)]).then(
      ([teamRead, missionRead]) => {
        if (!active || projectSelectionEpoch.current !== selectionEpoch) return;
        if (teamRead.status === "rejected") {
          setProjectReadFailure(describeLocalAccountError(teamRead.reason));
          return;
        }
        if (missionRead.status === "rejected") {
          setProjectReadFailure(describeLocalAccountError(missionRead.reason));
          return;
        }
        const loadedTeams = teamRead.value;
        const loadedMissions = missionRead.value;
        const outsideSelection = (row: TeamView | MissionView) =>
          row.projectId !== loadedProjectId || row.workspaceId !== selectedProject.workspaceId;
        if (loadedTeams.some(outsideSelection) || loadedMissions.some(outsideSelection)) {
          const error = new Error("Beacon received a Team or Mission for another Project or Workspace.");
          setProjectReadFailure(describeLocalAccountError(error));
          return;
        }
        // A cached Team missing from a later list has no fresh eligibility.
        // Keep the confirmed roster visible, but withhold admission for this read.
        const returnedIds = new Set(loadedTeams.map((team) => team.id));
        if (teamsAtStart?.some((team) => !returnedIds.has(team.id))) {
          setProjectReadFailure("The Team list is incomplete. Recheck Teams and Missions before admitting a Mission.");
          return;
        }
        setTeams((current) => mergeProjectRows(current, loadedTeams, (row) => row.formedAtMs));
        setMissions((current) => mergeProjectRows(current, loadedMissions, (row) => row.admittedAtMs));
        setMissionsProjectId(loadedProjectId);
        setProjectReadFailure("");
      },
    );
    return () => {
      active = false;
    };
  }, [
    activeApplication,
    selectedProject?.id,
    selectedProject?.workspaceId,
    projectSelectionVersion,
    unlocked,
    workspaceVerifiedForReceipts,
    projectReadAttempt,
  ]);

  useEffect(() => {
    if (!unlocked) return;
    let active = true;
    let checking = false;
    const timer = window.setInterval(() => {
      if (checking) return;
      checking = true;
      void Promise.all([loadSessionStatus(), loadPlatformSessionMonitorStatus()]).then(
        ([nextSession, monitor]) => {
          if (!active) return;
          setSession(nextSession);
          if (nextSession.phase !== "unlocked") {
            activeWorkspaceIdRef.current = null;
            setWorkspaceVerifiedForReceipts(false);
            retirePendingNavigation({ preserveUnstartedLink: true });
            supersedePendingProjectCreations();
            retireProjectSelection();
            setForegroundVerified(false);
            setStarterOrganization(null);
            setResidents(null);
            portfolio.clear();
            setProjectsListFailure(null);
            setSelectedProject(null);
            setCharterHistory(null);
            setProjectPolicy(null);
            setProjectPolicyHistory(null);
            setProjectRepository(null);
            setProjectRepositoryHistory(null);
            setTeams(null);
            setMissions(null);
            setMissionsProjectId(null);
            closeProjectComposer();
            setActiveApplication("Briefing");
          }
          setPlatformMonitor(monitor);
        },
        () => {
          if (!active) return;
          activeWorkspaceIdRef.current = null;
          setWorkspaceVerifiedForReceipts(false);
          retirePendingNavigation({ preserveUnstartedLink: true });
          supersedePendingProjectCreations();
          retireProjectSelection();
          setSession(null);
          setForegroundVerified(false);
          setStarterOrganization(null);
          setResidents(null);
          portfolio.clear();
          setProjectsListFailure(null);
          setSelectedProject(null);
          setCharterHistory(null);
          setProjectPolicy(null);
          setProjectPolicyHistory(null);
          setProjectRepository(null);
          setProjectRepositoryHistory(null);
          setTeams(null);
          setMissions(null);
          setMissionsProjectId(null);
          closeProjectComposer();
          setViewState("error");
        },
      ).finally(() => {
        checking = false;
      });
    }, 1_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [unlocked]);

  useEffect(() => {
    if (!unlocked) return;
    let active = true;
    let renewing = false;
    let lastRenewal = 0;
    const renew = () => {
      const now = Date.now();
      if (renewing || now - lastRenewal < 30_000) return;
      renewing = true;
      void recordLocalOperatorActivity().then(
        () => {
          lastRenewal = Date.now();
        },
        () => {
          if (!active) return;
          activeWorkspaceIdRef.current = null;
          setWorkspaceVerifiedForReceipts(false);
          retirePendingNavigation({ preserveUnstartedLink: true });
          supersedePendingProjectCreations();
          retireProjectSelection();
          setSession(null);
          setForegroundVerified(false);
          setStarterOrganization(null);
          setResidents(null);
          portfolio.clear();
          setProjectsListFailure(null);
          setSelectedProject(null);
          setCharterHistory(null);
          setProjectPolicy(null);
          setProjectPolicyHistory(null);
          setProjectRepository(null);
          setProjectRepositoryHistory(null);
          setTeams(null);
          setMissions(null);
          setMissionsProjectId(null);
          closeProjectComposer();
          setViewState("error");
        },
      ).finally(() => {
        renewing = false;
      });
    };
    document.addEventListener("pointerdown", renew);
    document.addEventListener("keydown", renew);
    return () => {
      active = false;
      document.removeEventListener("pointerdown", renew);
      document.removeEventListener("keydown", renew);
    };
  }, [unlocked]);

  useEffect(() => {
    let active = true;
    const conceal = () => {
      foregroundEligible.current = false;
      foregroundEpoch.current += 1;
      activeWorkspaceIdRef.current = null;
      setWorkspaceVerifiedForReceipts(false);
      retirePendingNavigation({ preserveUnstartedLink: true });
      supersedePendingProjectCreations();
      closeProjectComposer();
      retireProjectSelection();
      portfolio.clear();
      setForegroundVerified(false);
    };
    const verifyBeforeReveal = () => {
      if (document.visibilityState === "hidden") return;
      foregroundEligible.current = true;
      const verificationEpoch = ++foregroundEpoch.current;
      setForegroundVerified(false);
      void loadSessionStatus().then(
        (nextSession) => {
          if (!active) return;
          applyVerifiedSession(nextSession, verificationEpoch);
        },
        () => {
          if (!active) return;
          setSession(null);
          setForegroundVerified(false);
          setViewState("error");
        },
      );
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") conceal();
      else verifyBeforeReveal();
    };
    window.addEventListener("blur", conceal);
    window.addEventListener("focus", verifyBeforeReveal);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      active = false;
      window.removeEventListener("blur", conceal);
      window.removeEventListener("focus", verifyBeforeReveal);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const updateSystemTheme = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches);
    setSystemPrefersDark(mediaQuery.matches);
    mediaQuery.addEventListener("change", updateSystemTheme);
    return () => mediaQuery.removeEventListener("change", updateSystemTheme);
  }, []);

  async function submitSetup(event: FormEvent) {
    event.preventDefault();
    const submittedPassword = password;
    const submittedConfirmation = confirmation;
    setPassword("");
    setConfirmation("");
    await runAction(async () => {
      const output = await beginLocalPasswordSetup(submittedPassword, submittedConfirmation);
      setRecoveryKey(output.recoveryKey);
    });
  }

  async function finishSetup() {
    await runAction(async () => {
      const verificationEpoch = foregroundEpoch.current;
      const nextSession = await completeLocalOperatorSetup(recoverySaved);
      setRecoveryKey("");
      setRecoverySaved(false);
      applyVerifiedSession(nextSession, verificationEpoch);
    });
  }

  async function submitSignIn(event: FormEvent) {
    event.preventDefault();
    const submittedPassword = password;
    setPassword("");
    await runAction(async () => {
      const verificationEpoch = foregroundEpoch.current;
      const nextSession = await signInWithLocalPassword(submittedPassword);
      applyVerifiedSession(nextSession, verificationEpoch);
    });
  }

  async function submitRecovery(event: FormEvent) {
    event.preventDefault();
    const submittedKey = recoveryKey;
    const submittedPassword = password;
    const submittedConfirmation = confirmation;
    setRecoveryKey("");
    setPassword("");
    setConfirmation("");
    await runAction(async () => {
      const verificationEpoch = foregroundEpoch.current;
      const output = await recoverLocalOperatorAccount(
        submittedKey,
        submittedPassword,
        submittedConfirmation,
      );
      setReplacementKey(output.recoveryKey);
      const nextSession = await loadSessionStatus();
      applyVerifiedSession(nextSession, verificationEpoch);
    });
  }

  async function lockSession() {
    await runAction(async () => {
      setSession(await lockLocalSession());
      activeWorkspaceIdRef.current = null;
      setWorkspaceVerifiedForReceipts(false);
      retirePendingNavigation({ preserveUnstartedLink: true });
      supersedePendingProjectCreations();
      retireProjectSelection();
      setForegroundVerified(false);
      setStarterOrganization(null);
      setResidents(null);
      portfolio.clear();
      setProjectsListFailure(null);
      setSelectedProject(null);
      setCharterHistory(null);
      setProjectPolicy(null);
      setProjectPolicyHistory(null);
      setProjectRepository(null);
      setProjectRepositoryHistory(null);
      setTeams(null);
      setMissions(null);
      setMissionsProjectId(null);
      closeProjectComposer();
      setLocalModelDiscovery(null);
      setLocalModelActivations(null);
      setLocalModelReview(null);
      setDiscoveringLocalModels(false);
      setActiveApplication("Briefing");
      setRecoveryMode(false);
      setReplacementKey("");
    });
  }

  async function checkLocalModels() {
    const publishActionError = beginFeedback();
    const requestEpoch = ++localModelDiscoveryEpoch.current;
    setDiscoveringLocalModels(true);
    clearActionErrorIf((owner) => owner.kind === "discovery");
    try {
      const [report, activations] = await Promise.all([
        discoverLocalModels(),
        loadLocalModelActivations(),
      ]);
      if (requestEpoch === localModelDiscoveryEpoch.current) {
        setLocalModelDiscovery(report);
        setLocalModelActivations(activations);
        setLocalModelReview(null);
      }
    } catch (error) {
      if (requestEpoch === localModelDiscoveryEpoch.current) {
        publishActionError(describeLocalAccountError(error), { kind: "discovery" });
      }
    } finally {
      if (requestEpoch === localModelDiscoveryEpoch.current) {
        setDiscoveringLocalModels(false);
      }
    }
  }

  async function recheckLiveDataEncryption() {
    const publishActionError = beginFeedback();
    const requestEpoch = ++liveDataEncryptionEpoch.current;
    setRecheckingLiveDataEncryption(true);
    clearActionErrorIf((owner) => owner.kind === "recheck");
    try {
      const report = await liveDataEncryptionStatus();
      if (requestEpoch === liveDataEncryptionEpoch.current) {
        setLiveDataEncryption(report);
      }
    } catch (error) {
      if (requestEpoch === liveDataEncryptionEpoch.current) {
        // Both surfaces: the action error for the operator's current gesture,
        // and the panel's own report so the failure outlives the click.
        setLiveDataEncryption(failedReadReport(error, Date.now()));
        publishActionError(describeLocalAccountError(error), { kind: "recheck" });
      }
    } finally {
      if (requestEpoch === liveDataEncryptionEpoch.current) {
        setRecheckingLiveDataEncryption(false);
      }
    }
  }

  async function reviewLocalModel(modelName: string, expectedDigest: string) {
    const requestEpoch = localModelDiscoveryEpoch.current;
    await runAction(async () => {
      const review = await inspectLocalModel(modelName, expectedDigest);
      if (requestEpoch === localModelDiscoveryEpoch.current) setLocalModelReview(review);
    });
  }

  async function activateReviewedLocalModel(
    review: LocalModelActivationReview,
    approvedFeatures: readonly ProviderFeature[],
  ) {
    const requestEpoch = localModelDiscoveryEpoch.current;
    await runAction(async () => {
      const activation = await activateLocalModel(review, approvedFeatures);
      if (requestEpoch !== localModelDiscoveryEpoch.current) return;
      setLocalModelActivations((current) => replaceLocalModelActivation(current, activation));
      if (residentConfigurations !== null) {
        setResidentConfigurations(await loadResidentConfigurations());
      }
      setLocalModelReview(null);
    });
  }

  async function deactivateActiveLocalModel(expectedActivationId: string) {
    const requestEpoch = localModelDiscoveryEpoch.current;
    await runAction(async () => {
      const activation = await deactivateLocalModel(expectedActivationId);
      if (requestEpoch !== localModelDiscoveryEpoch.current) return;
      setLocalModelActivations((current) => replaceLocalModelActivation(current, activation));
      if (residentConfigurations !== null) {
        setResidentConfigurations(await loadResidentConfigurations());
      }
      setLocalModelReview(null);
    });
  }

  async function saveSessionPolicy(event: FormEvent) {
    event.preventDefault();
    const value = Number(timeoutMinutes);
    await runAction(async () => {
      const policy = await setLocalSessionTimeout(value);
      setTimeoutMinutes(String(policy.inactivityTimeoutMinutes));
    });
  }

  async function starterAction(request: StarterResidentDraft[] | "discard" | "check") {
    if (busy || !starterOrganization || starterOrganization.decision !== "proposed") return;
    if ((request === "check") !== (starterRecovery !== null)) return;
    const { workspaceId, proposalVersion } = starterOrganization;
    const foreground = foregroundEpoch.current;
    const lock = receiptSignal.current.lockEpoch;
    const current = () =>
      foreground === foregroundEpoch.current && lock === receiptSignal.current.lockEpoch &&
      isVerifiedCurrentWorkspace(workspaceId);
    if (!current()) return;

    let recovery = starterRecovery;
    await runAction(async () => {
      const organization = request === "check"
        ? await loadStarterOrganization()
        : request === "discard"
          ? await discardStarterOrganization(proposalVersion)
          : await acceptStarterOrganization(proposalVersion, request);
      if (!current()) return;
      const { decision } = organization;
      if (
        organization.workspaceId !== workspaceId || organization.proposalVersion !== proposalVersion ||
        (request === "discard" && decision !== "discarded") ||
        (Array.isArray(request) && (
          decision !== "accepted" ||
          organization.residents.length !== request.length ||
          !organization.residents.every((row) => request.some((draft) =>
            draft.role === row.role && draft.displayName === row.displayName
          ))
        )) ||
        (recovery === "decided" && decision === "proposed") ||
        (recovery && typeof recovery === "object" &&
          (decision !== recovery.decision || !matchesStarterRoster(organization, recovery.residents)))
      ) {
        throw { code: "starter_organization_unavailable" };
      }

      // A later lifecycle decision may change availability. Only identity, role
      // and name must still agree with the admitted roster.
      if (decision !== "proposed") recovery = organization;
      const roster = request === "discard" ? [] : await loadResidents();
      if (!current()) return;
      if (roster.some((row) => row.workspaceId !== workspaceId) ||
          !matchesStarterRoster(organization, roster)) {
        throw { code: "starter_organization_unavailable" };
      }
      setStarterRecovery(null);
      setStarterOrganization(organization);
      setResidents(roster);
    }, {
      canPublishError: (_unconfirmed, code) => {
        if (!current()) return false;
        if (recovery) setStarterRecovery(recovery);
        else if (code !== "invalid_starter_roster") {
          setStarterRecovery(code === "starter_decision_recorded" ? "decided" : "unknown");
        }
        return true;
      },
    });
  }

  async function changeResident(
    action: (
      residentId: string,
      expectedDecisionId: string | null,
    ) => Promise<ResidentAgentView>,
    resident: ResidentAgentView,
  ) {
    await runAction(async () => {
      const changed = await action(resident.id, resident.latestDecisionId);
      setResidents((current) =>
        current?.map((item) => (item.id === changed.id ? changed : item)) ?? null,
      );
      if (residentConfigurations !== null) {
        setResidentConfigurations(await loadResidentConfigurations());
      }
    });
  }

  /** Briefing's recent Receipts: one Workspace-scoped read, bounded by the
   *  daemon.
   *
   *  This used to fan out over `projects` and merge Project-scoped pages, which
   *  put a domain join, a bound and an ordering policy in the interface --
   *  the three things AGENTS.md:173 keeps out of a UI app. The panel now
   *  renders what one Query answered and adds nothing to it.
   */
  async function loadRecentReceipts() {
    receiptSignal.current.readingStartedInView = true;
    const requestEpoch = ++receiptSignal.current.readEpoch;
    setLoadingRecentReceipts(true);
    setRecentReceiptFailure("");
    try {
      const page = await readRecentReceipts(RECENT_RECEIPT_RUN_WINDOW);
      if (requestEpoch !== receiptSignal.current.readEpoch) return;
      setRecentReceiptPage(page);
      setRecentReceiptFreshness("current");
    } catch (error) {
      if (requestEpoch !== receiptSignal.current.readEpoch) return;
      // Kept where the panel can show it, so a failed read is never mistaken
      // for a Workspace with no Receipts.
      setRecentReceiptPage(null);
      // `preflight_unavailable` is reused by the daemon for this read, and its
      // shared copy says "Beacon could not record the preflight" -- false for a
      // Query that records nothing. A failed read and an unconfirmed
      // preflight submission need different explanations.
      setRecentReceiptFailure(
        isPreflightUnavailable(error)
          ? "Beacon could not read recent Run and Receipt state."
          : describeLocalAccountError(error),
      );
    } finally {
      if (requestEpoch === receiptSignal.current.readEpoch) setLoadingRecentReceipts(false);
    }
  }

  async function refreshResidents() {
    await runAction(async () => {
      const [loadedResidents, configurations] = await Promise.all([
        loadResidents(),
        residentConfigurations === null
          ? Promise.resolve(null)
          : loadResidentConfigurations(),
      ]);
      setResidents(loadedResidents);
      if (configurations !== null) setResidentConfigurations(configurations);
    });
  }

  async function reviewResidentConfigurations() {
    setLoadingResidentConfigurations(true);
    await runAction(async () => {
      const [catalog, configurations, activations] = await Promise.all([
        loadResidentCapabilityCatalog(),
        loadResidentConfigurations(),
        loadLocalModelActivations(),
      ]);
      setResidentCapabilityCatalog(catalog);
      setResidentConfigurations(configurations);
      setLocalModelActivations(activations);
    });
    setLoadingResidentConfigurations(false);
  }

  async function saveResidentConfiguration(
    residentId: string,
    expectedDecisionId: string | null,
    activationId: string,
    selectedCapabilities: readonly BeaconCapability[],
  ) {
    await runAction(async () => {
      const configuration = await configureResident(
        residentId,
        expectedDecisionId,
        activationId,
        selectedCapabilities,
      );
      setResidentConfigurations((current) =>
        replaceResidentConfiguration(current, configuration),
      );
    });
  }

  async function removeResidentConfiguration(
    residentId: string,
    expectedDecisionId: string,
  ) {
    await runAction(async () => {
      const configuration = await clearResidentConfiguration(
        residentId,
        expectedDecisionId,
      );
      setResidentConfigurations((current) =>
        replaceResidentConfiguration(current, configuration),
      );
    });
  }

  async function openProjectChoice(choice: ProjectNavigationChoice): Promise<void> {
    const { projectId } = choice;
    supersedePendingProjectCreations();
    if (choice.origin !== "link") {
      cancelPendingObjectLink();
    } else {
      projectNavigation.current.linkPhase = "in_flight";
    }

    const expectedWorkspaceId = activeWorkspaceIdRef.current;
    if (expectedWorkspaceId === null) {
      if (choice.origin === "link") {
        openingLinkedProject.current = "";
      }
      return;
    }

    const attemptId = ++projectNavigation.current.attemptId;
    projectNavigation.current.inFlightAttemptId = attemptId;
    const requestKey = choice.origin === "link" ? `${choice.linkEpoch}:${projectId}` : "";
    const expectedForegroundEpoch = foregroundEpoch.current;
    const expectedLockEpoch = receiptSignal.current.lockEpoch;

    const isCurrentChoice = () =>
      projectNavigation.current.attemptId === attemptId &&
      foregroundEligible.current &&
      foregroundEpoch.current === expectedForegroundEpoch &&
      receiptSignal.current.lockEpoch === expectedLockEpoch &&
      expectedWorkspaceId !== null &&
      activeWorkspaceIdRef.current === expectedWorkspaceId &&
      (choice.origin !== "link" || objectLinkEpoch.current === choice.linkEpoch);

    let runEpoch: number | null = null;
    try {
      await runAction(
        async () => {
          runEpoch = actionRunEpoch.current;
          projectNavigation.current.openActionEpoch = runEpoch;
          const [project, history, policy, policyHistory, repository, repositoryHistory] =
            await Promise.all([
              loadProject(projectId),
              loadProjectCharterHistory(projectId),
              loadProjectPolicy(projectId),
              loadProjectPolicyHistory(projectId),
              loadProjectRepository(projectId),
              loadProjectRepositoryHistory(projectId),
            ]);
          if (!isCurrentChoice()) return;

          if (
            expectedWorkspaceId === null ||
            project.id !== projectId ||
            project.workspaceId !== expectedWorkspaceId
          ) {
            throw new Error("Beacon received an unexpected Project or Workspace.");
          }
          if (history.at(-1)?.revision !== project.charter.revision) {
            throw new Error("Beacon received inconsistent Project Charter history.");
          }
          if (
            policy !== null &&
            (policy.projectId !== projectId || policy.workspaceId !== expectedWorkspaceId)
          ) {
            throw new Error("Beacon received inconsistent Project Policy identity.");
          }
          if (
            policyHistory.some(
              (entry) =>
                entry.projectId !== projectId || entry.workspaceId !== expectedWorkspaceId,
            )
          ) {
            throw new Error("Beacon received inconsistent Project Policy history identity.");
          }
          if ((policyHistory.at(-1)?.revision ?? null) !== (policy?.revision ?? null)) {
            throw new Error("Beacon received inconsistent Project Policy history.");
          }
          if (
            repository !== null &&
            (repository.projectId !== projectId ||
              repository.workspaceId !== expectedWorkspaceId)
          ) {
            throw new Error("Beacon received inconsistent Project Repository identity.");
          }
          if (
            repositoryHistory.some(
              (entry) =>
                entry.projectId !== projectId || entry.workspaceId !== expectedWorkspaceId,
            )
          ) {
            throw new Error("Beacon received inconsistent Project Repository history identity.");
          }
          if ((repositoryHistory.at(-1)?.revision ?? null) !== (repository?.revision ?? null)) {
            throw new Error("Beacon received inconsistent Project Repository history.");
          }
          if (!isCurrentChoice()) return;

          // A verified detail can advance the list after a lost save reply.
          // It says nothing about which submission produced that revision.
          portfolio.revised(expectedWorkspaceId, project);
          linkField.changeContext();
          setSelectedProject(project);
          setProjectSelectionVersion((version) => version + 1);
          setCharterHistory(history);
          setProjectPolicy(policy);
          setProjectPolicyHistory(policyHistory);
          setProjectRepository(repository);
          setProjectRepositoryHistory(repositoryHistory);
          setTeams(null);
          setMissions(null);
          setMissionsProjectId(null);
          setProjectReadFailure("");
          closeProjectComposer();
          setLinkedMissionId(null);
          // Only an accepted open replaces the selection and its pending requests.
          // Even a same-ID reopen starts a fresh view.
          retireProjectSelection();
          displayedCharterRevision.current = project.charter.revision;
          displayedBinding.current = repository;
          clearActionErrorIf(
            (owner) =>
              owner.kind === "project" &&
              (owner.selectionEpoch < projectSelectionEpoch.current ||
                owner.surface === "selection"),
          );
          if (choice.origin === "receipt") {
            setActiveApplication("Projects");
          } else if (choice.origin === "link") {
            setActiveApplication("Projects");
            if (choice.linkKind === "project") {
              setLinkedMissionId(null);
              linkField.show(
                "Opened the named Project from the Beacon link.",
                { kind: "destination", epoch: choice.linkEpoch },
              );
              updatePendingObjectLink(null);
              projectNavigation.current.linkPhase = "idle";
            }
          }
        },
        {
          clearError: (owner) => owner.kind === "project" && owner.surface === "selection",
          canPublishError: isCurrentChoice,
          onError: () => {
            if (choice.origin === "link" && isCurrentChoice()) {
              linkField.show(
                "Beacon could not open the Project named by that link.",
                { kind: "refusal", epoch: choice.linkEpoch },
              );
              updatePendingObjectLink(null);
              projectNavigation.current.linkPhase = "idle";
            }
          },
          errorOwner: () => ({
            kind: "project",
            selectionEpoch: projectSelectionEpoch.current,
            charterRevision: null,
            repositoryRevision: null,
            attemptId: null,
            surface: "selection",
          }),
        },
      );
    } finally {
      if (projectNavigation.current.inFlightAttemptId === attemptId) {
        projectNavigation.current.inFlightAttemptId = null;
      }
      if (runEpoch !== null && projectNavigation.current.openActionEpoch === runEpoch) {
        projectNavigation.current.openActionEpoch = null;
      }
      if (choice.origin === "link" && openingLinkedProject.current === requestKey) {
        openingLinkedProject.current = "";
      }
    }
  }

  // Retry and the draft recheck both retire the old eligibility immediately.
  // Only a successful paired read restores admission for this Project.
  function retryProjectRead() {
    setMissionsProjectId(null);
    setProjectReadFailure("");
    setProjectReadAttempt((attempt) => attempt + 1);
  }

  // Return to the existing portfolio without a new read. Retire the
  // detail, its editor and its preflight display together.
  function closeProject() {
    retirePendingNavigation({ cancelPendingLink: true });
    supersedePendingProjectCreations();
    setSelectedProject(null);
    setCharterHistory(null);
    setProjectPolicy(null);
    setProjectPolicyHistory(null);
    setProjectRepository(null);
    setProjectRepositoryHistory(null);
    setTeams(null);
    setMissions(null);
    setMissionsProjectId(null);
    setProjectReadFailure("");
    retireProjectSelection();
    closeProjectComposer();
    setLinkedMissionId(null);
  }

  async function createProjectFromCharter(draft: ProjectDraft) {
    const expectedWorkspaceId = activeWorkspaceIdRef.current;
    const composerSessionId = activeProjectComposerSession.current;
    const draftRevision = projectDraftRevision.current;
    if (
      expectedWorkspaceId === null ||
      composerSessionId === null ||
      createdProjectName !== null ||
      pendingProjectCreations.current.has(composerSessionId)
    ) {
      return;
    }
    cancelPendingObjectLink();
    retirePendingNavigation({ cancelPendingLink: false });
    const publishActionError = beginFeedback();
    const attemptId = ++projectCreationAttempt.current;
    const expectedForegroundEpoch = foregroundEpoch.current;
    const expectedLockEpoch = receiptSignal.current.lockEpoch;
    const pending: PendingProjectCreation = {
      attemptId,
      composerSessionId,
      workspaceId: expectedWorkspaceId,
      lockEpoch: expectedLockEpoch,
      foregroundEpoch: expectedForegroundEpoch,
      selectionSuperseded: false,
      refusalSuperseded: false,
    };
    pendingProjectCreations.current.set(composerSessionId, pending);
    setSubmittingProjectComposerIds((current) =>
      current.includes(composerSessionId) ? current : [...current, composerSessionId],
    );
    clearActionErrorIf((owner) =>
      owner.kind === "project" && (owner.surface === "selection" || owner.surface === "creation"),
    );

    const isSameWorkspaceWithoutLock = () =>
      isVerifiedCurrentWorkspace(expectedWorkspaceId) &&
      receiptSignal.current.lockEpoch === expectedLockEpoch;

    const isOriginalComposerStillMounted = () =>
      activeProjectComposerSession.current === composerSessionId &&
      foregroundEpoch.current === expectedForegroundEpoch &&
      isSameWorkspaceWithoutLock();

    const canSelectCreatedProject = () =>
      !pending.selectionSuperseded && isOriginalComposerStillMounted();

    try {
      const created = await createProject(draft);
      if (!isSameWorkspaceWithoutLock()) {
        if (isVerifiedCurrentWorkspace(expectedWorkspaceId)) portfolio.refresh(expectedWorkspaceId);
        return;
      }
      if (created.workspaceId !== expectedWorkspaceId) {
        throw new Error("Beacon received a Project for another Workspace.");
      }
      portfolio.created(expectedWorkspaceId, {
        id: created.id,
        name: created.name,
        charterRevision: created.charter.revision,
        autonomyProfile: created.charter.autonomyProfile,
        createdAtMs: created.createdAtMs,
      });
      if (!isOriginalComposerStillMounted()) return;
      if (draftRevision !== projectDraftRevision.current) {
        setCreatedProjectName(created.name);
        return;
      }
      if (!canSelectCreatedProject()) {
        closeProjectComposer();
        return;
      }

      linkField.changeContext();
      setSelectedProject(created);
      setProjectSelectionVersion((version) => version + 1);
      setCharterHistory([created.charter]);
      setProjectPolicy(null);
      setProjectPolicyHistory([]);
      setProjectRepository(null);
      retireProjectSelection();
      displayedCharterRevision.current = created.charter.revision;
      displayedBinding.current = null;
      clearActionErrorIf(
        (owner) =>
          owner.kind === "project" &&
          (owner.selectionEpoch < projectSelectionEpoch.current ||
            owner.surface === "selection"),
      );
      setProjectRepositoryHistory([]);
      setTeams([]);
      setMissions([]);
      setMissionsProjectId(created.id);
      setProjectReadFailure("");
      setLinkedMissionId(null);
      closeProjectComposer();
    } catch (error) {
      if (!isSameWorkspaceWithoutLock()) return;
      // Only draft validation is known to precede the write. A transport
      // error (including local_request_failed) can follow a committed row.
      // A newer open supersedes ordinary refusals, but if the form is still
      // here the operator needs to know that submitting could duplicate it.
      const refused = typeof error === "object" && error !== null &&
        "code" in error && error.code === "invalid_project";
      if (!refused) portfolio.unconfirmedCreate(expectedWorkspaceId, attemptId, draft.name);
      if (!isOriginalComposerStillMounted() || (refused && pending.refusalSuperseded)) return;
      const message = refused
        ? describeLocalAccountError(error)
        : `Beacon could not confirm whether the Project was created. It may already exist. Reopen Beacon and look for “${draft.name}” in Projects before trying again.`;
      publishActionError(message, {
        kind: "project",
        selectionEpoch: projectSelectionEpoch.current,
        charterRevision: null,
        repositoryRevision: null,
        attemptId,
        surface: "creation",
      });
    } finally {
      if (pendingProjectCreations.current.get(composerSessionId)?.attemptId === attemptId) {
        pendingProjectCreations.current.delete(composerSessionId);
      }
      setSubmittingProjectComposerIds((current) =>
        current.filter((id) => id !== composerSessionId),
      );
    }
  }

  function adoptCurrentCharterForDraft() {
    const revision = displayedCharterRevision.current;
    if (revision !== null) editor.adoptCharter(revision);
  }

  async function publishCharterRevision(draft: ProjectCharterDraft) {
    if (!selectedProject || editor.form?.kind !== "charter") return;
    if (editor.form.charterRevision !== displayedCharterRevision.current) return;
    const submission = editor.captureDraft();
    const attemptId = ++latestCharterAttempt.current;
    const selectionEpoch = projectSelectionEpoch.current;
    const expectedCharterRevision = editor.form.charterRevision;
    const expectedWorkspaceId = receiptSignal.current.workspaceId;
    const expectedLockEpoch = receiptSignal.current.lockEpoch;
    const expectedForegroundEpoch = foregroundEpoch.current;
    const isSameWorkspaceWithoutLock = () =>
      expectedWorkspaceId !== null &&
      isVerifiedCurrentWorkspace(expectedWorkspaceId) &&
      receiptSignal.current.lockEpoch === expectedLockEpoch;
    const isSameWorkspaceSession = () =>
      isSameWorkspaceWithoutLock() && foregroundEpoch.current === expectedForegroundEpoch;
    const isCurrentSelection = () =>
      projectSelectionEpoch.current === selectionEpoch && isSameWorkspaceSession();
    const canPublishCharterError = (unconfirmed: boolean) =>
      isCurrentSelection() &&
      (submission.ownsFeedback() || unconfirmed) &&
      attemptId > adoptedCharterAttempt.current;
    await runAction(
      async () => {
        const revised = await reviseProjectCharter(
          selectedProject.id,
          expectedCharterRevision,
          draft,
        );
        if (revised.workspaceId !== expectedWorkspaceId || revised.id !== selectedProject.id) {
          throw new Error("Beacon received a Charter for another Project.");
        }
        if (!isSameWorkspaceWithoutLock()) {
          if (expectedWorkspaceId !== null && isVerifiedCurrentWorkspace(expectedWorkspaceId)) {
            portfolio.refresh(expectedWorkspaceId);
          }
          return;
        }
        if (expectedWorkspaceId !== null) {
          portfolio.revised(expectedWorkspaceId, revised);
        }
        if (!isCurrentSelection()) return;
        const previousCharterRevision = displayedCharterRevision.current ?? 0;
        const advancesDisplayedCharter = revised.charter.revision > previousCharterRevision;
        setCharterHistory((current) => mergeProjectCharterHistory(current, revised.charter));
        if (!advancesDisplayedCharter) return;
        displayedCharterRevision.current = revised.charter.revision;
        adoptedCharterAttempt.current = Math.max(adoptedCharterAttempt.current, attemptId);
        setSelectedProject(revised);
        setProjectPolicy((current) =>
          current
            ? {
                ...current,
                appliesToCurrentCharter:
                  current.appliesToCurrentCharter &&
                  current.charterRevision === revised.charter.revision,
              }
            : null,
        );
        setProjectPolicyHistory((current) =>
          current?.map((policy) => ({
            ...policy,
            appliesToCurrentCharter:
              policy.appliesToCurrentCharter &&
              policy.charterRevision === revised.charter.revision,
          })) ?? null,
        );
        setProjectRepository((current) =>
          current
            ? {
                ...current,
                appliesToCurrentCharter:
                  current.appliesToCurrentCharter &&
                  current.charterRevision === revised.charter.revision,
              }
            : null,
        );
        setProjectRepositoryHistory((current) =>
          current?.map((repository) => ({
            ...repository,
            appliesToCurrentCharter:
              repository.appliesToCurrentCharter &&
              repository.charterRevision === revised.charter.revision,
          })) ?? null,
        );
        // The saved revision changes which detail may be shown. It cannot
        // settle a separate preflight or authorize a second one.
        clearActionErrorIf(
          (owner) =>
            owner.kind === "project" &&
            owner.selectionEpoch === selectionEpoch &&
            ((owner.surface === "charter" &&
              owner.attemptId !== null &&
              owner.attemptId < attemptId) ||
              ((owner.surface === "preflight" ||
                (owner.surface === "binding" && !owner.unconfirmed && !editor.ownsBinding(owner.charterRevision))) &&
                owner.charterRevision !== null &&
                owner.charterRevision < revised.charter.revision)),
        );
        if (attemptId === latestCharterAttempt.current) submission.closeIfUnchanged();
      },
      {
        canPublishError: canPublishCharterError,
        errorOwner: {
          kind: "project",
          selectionEpoch,
          charterRevision: expectedCharterRevision,
          repositoryRevision: null,
          attemptId,
          surface: "charter",
        },
      },
    );
  }

  // A failed navigation does not revoke the displayed Project. Only replacing the
  // selection or its editor retires these results, including configuration reads.
  async function runEditorRequest<T>(
    operation: EditorOperation,
    load: () => Promise<T>,
    accept: (result: T) => void,
  ) {
    if (!selectedProject) return;
    const request = editor.beginRequest(operation === "prepare" ? "prepare" : "submit");
    if (!request) return;
    const selectionEpoch = projectSelectionEpoch.current;
    const current = () =>
      request.current() &&
      selectionEpoch === projectSelectionEpoch.current &&
      activeWorkspaceIdRef.current === selectedProject.workspaceId;
    try {
      await runAction(
        async () => {
          const result = await load();
          if (!current()) return;
          accept(result);
          if (operation !== "prepare") editor.closeAfterSave();
        },
        {
          canPublishError: current,
          errorOwner: {
            kind: "project",
            selectionEpoch,
            charterRevision: selectedProject.charter.revision,
            repositoryRevision: null,
            attemptId: null,
            surface: "editor",
            operation,
          },
        },
      );
    } finally {
      request.finish();
    }
  }

  async function publishTeamLeadPolicy(draft: ProjectPolicyDraft) {
    if (!selectedProject || editor.form?.kind !== "policy") return;
    const expectedCharterRevision = editor.form.charterRevision;
    if (expectedCharterRevision !== displayedCharterRevision.current) return;
    const prior = projectPolicy?.revision ?? null;
    await runEditorRequest(
      "policy",
      () => publishProjectPolicy(selectedProject.id, expectedCharterRevision, prior, draft),
      (published) => {
        if (
          published.workspaceId !== selectedProject.workspaceId ||
          published.projectId !== selectedProject.id ||
          published.charterRevision !== expectedCharterRevision ||
          published.revision !== (prior ?? 0) + 1
        ) throw new Error("Beacon received an inconsistent Policy revision.");
        // A publication compares the prior revision before advancing it.
        // This settles a lost reply on that basis. Team and Mission saves
        // have no equivalent guarantee.
        clearActionErrorIf((owner) =>
          owner.kind === "project" && owner.selectionEpoch === projectSelectionEpoch.current &&
          owner.surface === "editor" && owner.operation === "policy" && owner.unconfirmed === true
        );
        const policy = {
          ...published,
          appliesToCurrentCharter:
            published.appliesToCurrentCharter &&
            published.charterRevision === displayedCharterRevision.current,
        };
        setProjectPolicy(policy);
        setProjectPolicyHistory((current) => [...(current ?? []), policy]);
      },
    );
  }

  async function bindRepository(draft: RepositoryDraft) {
    if (!selectedProject || editor.form?.kind !== "repository") return;
    if (editor.form.charterRevision !== displayedCharterRevision.current) return;
    editor.cancelPreparation();
    const attemptId = ++latestBindingAttempt.current;
    const submission = editor.captureDraft();
    const selectionEpoch = projectSelectionEpoch.current;
    const expectedCharterRevision = editor.form.charterRevision;
    const expectedPriorRepositoryRevision = editor.form.baseRevision;
    const expectedPriorRepositoryRevisionArg =
      expectedPriorRepositoryRevision === 0 ? null : expectedPriorRepositoryRevision;
    const expectedWorkspaceId = receiptSignal.current.workspaceId;
    const expectedLockEpoch = receiptSignal.current.lockEpoch;
    const expectedForegroundEpoch = foregroundEpoch.current;
    const isCurrentSelection = () =>
      projectSelectionEpoch.current === selectionEpoch &&
      receiptSignal.current.unlocked &&
      receiptSignal.current.workspaceId !== null &&
      receiptSignal.current.workspaceId === expectedWorkspaceId &&
      receiptSignal.current.lockEpoch === expectedLockEpoch &&
      foregroundEpoch.current === expectedForegroundEpoch;
    const canPublishBindingError = (unconfirmed: boolean, code: unknown) =>
      isCurrentSelection() &&
      (submission.ownsFeedback() || unconfirmed) &&
      (code !== "stale_charter_revision" || !submission.bindingAdoptedCharter()) &&
      attemptId > adoptedBindingAttempt.current;
    await runAction(
      async () => {
        const bound = await bindProjectRepository(
          selectedProject.id,
          expectedCharterRevision,
          expectedPriorRepositoryRevisionArg,
          draft,
        );
        if (!isCurrentSelection()) return;
        if (bound.workspaceId !== selectedProject.workspaceId || bound.projectId !== selectedProject.id) {
          throw new Error("Beacon received a Repository for another Project.");
        }
        const currentCharterRevision = displayedCharterRevision.current;
        const appliesToCurrentCharter =
          bound.appliesToCurrentCharter &&
          currentCharterRevision !== null &&
          bound.charterRevision === currentCharterRevision;
        const normalizedBound: ProjectRepository = {
          ...bound,
          appliesToCurrentCharter,
        };
        const previousRepositoryRevision = displayedBinding.current?.revision ?? 0;
        const advancesDisplayedRepository = normalizedBound.revision > previousRepositoryRevision;
        setProjectRepositoryHistory((current) =>
          mergeProjectRepositoryHistory(current, normalizedBound),
        );
        if (advancesDisplayedRepository) {
          displayedBinding.current = normalizedBound;
          adoptedBindingAttempt.current = Math.max(adoptedBindingAttempt.current, attemptId);
          setProjectRepository(normalizedBound);
          clearActionErrorIf((owner) => {
            if (owner.kind !== "project" || owner.selectionEpoch !== selectionEpoch) return false;
            const current = appliesToCurrentCharter && owner.charterRevision === normalizedBound.charterRevision;
            if (owner.surface === "binding") {
              return (owner.unconfirmed || current) && owner.attemptId !== null && owner.attemptId < attemptId;
            }
            return current && owner.surface === "preflight" &&
              (owner.repositoryRevision === null || owner.repositoryRevision < normalizedBound.revision);
          });
          if (appliesToCurrentCharter && attemptId === latestBindingAttempt.current) submission.closeIfUnchanged();
        }
      },
      {
        canPublishError: canPublishBindingError,
        errorOwner: {
          kind: "project",
          selectionEpoch,
          charterRevision: expectedCharterRevision,
          repositoryRevision: expectedPriorRepositoryRevision,
          attemptId,
          surface: "binding",
        },
      },
    );
  }

  async function preflightChecks() {
    if (!selectedProject) return;
    const request = preflight.begin();
    if (!request) return;
    const selectionEpoch = projectSelectionEpoch.current;
    const charterRevision = selectedProject.charter.revision;
    const repositoryRevision = projectRepository?.revision ?? null;
    const token: PreflightSignalToken = {
      workspaceId: receiptSignal.current.workspaceId,
      lockEpoch: receiptSignal.current.lockEpoch,
    };
    const current = () =>
      request.current() &&
      receiptSignal.current.unlocked &&
      receiptSignal.current.workspaceId === selectedProject.workspaceId &&
      receiptSignal.current.lockEpoch === token.lockEpoch;

    try {
      await runAction(
        async () => {
          preflightActionEpoch.current = actionRunEpoch.current;
          let receipt: PreflightReceipt;
          try {
            receipt = await preflightProjectChecks(selectedProject.id);
            if (!belongsToProject(receipt, selectedProject)) {
              throw new Error("Beacon could not match the preflight Receipt to this Project.");
            }
          } catch (error) {
            settlePreflightSignal(token, "unknown");
            if (current()) request.settle(null);
            throw error;
          }
          settlePreflightSignal(token, "recorded");
          if (current()) request.settle(receipt);
        },
        {
          // Preserve the unknown status, but never put an old action error
          // against a new Charter or a newer binding for this Charter.
          canPublishError: () =>
            current() &&
            displayedCharterRevision.current === charterRevision &&
            (displayedBinding.current?.charterRevision !== charterRevision ||
              displayedBinding.current.revision === repositoryRevision),
          errorOwner: {
            kind: "project",
            selectionEpoch,
            charterRevision,
            repositoryRevision,
            attemptId: null,
            surface: "preflight",
          },
        },
      );
    } finally {
      if (request.current()) preflightActionEpoch.current = null;
      request.finish();
    }
  }

  async function prepareTeamFormation() {
    if (editor.form?.kind === "team") {
      editor.recheckTeam();
      return;
    }
    await runEditorRequest(
      "prepare",
      loadResidentConfigurations,
      (configurations) => editor.open(teamEditor(configurations)),
    );
  }

  async function formProjectTeam(draft: TeamDraft) {
    if (!selectedProject || editor.form?.kind !== "team" || editor.form.roster.status !== "ready") return;
    await runEditorRequest(
      "team",
      () => formTeam(draft),
      (formed) => {
        if (formed.projectId !== selectedProject.id || formed.workspaceId !== selectedProject.workspaceId) {
          throw new Error("Beacon received a Team for another Project.");
        }
        // A read that already includes this Team may have newer eligibility
        // than the formation reply. Only fill a missing row.
        setTeams((current) => current?.some((team) => team.id === formed.id)
          ? current
          : mergeProjectRows(current, [formed], (row) => row.formedAtMs));
      },
    );
  }

  async function admitProjectMission(draft: MissionDraft) {
    if (!selectedProject || editor.form?.kind !== "mission" || missionsProjectId !== selectedProject.id) return;
    if (
      draft.expectedCharterRevision !== editor.form.charterRevision ||
      draft.expectedCharterRevision !== displayedCharterRevision.current
    ) return;
    await runEditorRequest(
      "mission",
      () => admitMission(draft),
      (admitted) => {
        if (admitted.projectId !== selectedProject.id || admitted.workspaceId !== selectedProject.workspaceId) {
          throw new Error("Beacon received a Mission for another Project.");
        }
        setMissions((current) => mergeProjectRows(current, [admitted], (row) => row.admittedAtMs));
      },
    );
  }

  async function runAction(
    action: () => Promise<void>,
    options?: {
      clearError?: (owner: ActionErrorOwner) => boolean;
      canPublishError?: (unconfirmed: boolean, code: unknown) => boolean;
      onError?: () => void;
      errorOwner?: ActionErrorOwner | (() => ActionErrorOwner);
    },
  ) {
    const publishActionError = beginFeedback();
    const epoch = ++actionRunEpoch.current;
    setBusy(true);
    if (options?.clearError) {
      clearActionErrorIf(options.clearError);
    } else {
      clearTransientFeedback(options?.errorOwner);
    }
    try {
      await action();
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
      // Store errors cannot tell the operator whether a submitted save
      // took effect. Keep them distinct from a stale or invalid draft.
      const unconfirmed = typeof code !== "string" || code === "local_request_failed" ||
        code === "project_unavailable" || code === "project_repository_unavailable";
      if (options?.canPublishError && !options.canPublishError(unconfirmed, code)) return;
      options?.onError?.();
      const owner =
        typeof options?.errorOwner === "function"
          ? options.errorOwner()
          : (options?.errorOwner ?? { kind: "other" });
      let message = describeLocalAccountError(error);
      if (owner.kind === "project" && owner.surface === "preflight" && isPreflightUnavailable(error)) {
        message = "Beacon could not confirm the preflight.";
      }
      if (owner.kind === "project") {
        if (owner.surface === "binding" && code === "stale_charter_revision") {
          publishActionError(message, { ...owner, staleCharter: true });
          return;
        }
        const notice = unconfirmedSaveMessage(owner, code, unconfirmed);
        if (notice) {
          publishActionError(notice, { ...owner, unconfirmed: true });
          return;
        }
      }
      publishActionError(message, owner);
    } finally {
      if (actionRunEpoch.current === epoch) setBusy(false);
    }
  }

  return (
    <FluentProvider
      className={classes.provider}
      theme={resolvedTheme === "dark" ? darkTheme : lightTheme}
    >
      <a href="#main-content" onClick={() => mainContentRef.current?.focus()}>
        Skip to main content
      </a>
      <div className={`${classes.shell} desktop-shell`}>
        <nav className={classes.rail} aria-label="Beacon applications">
          <div className={classes.brand}>Beacon</div>
          {applications.map((application) => (
            <Button
              key={application}
              className={classes.navigationButton}
              appearance="subtle"
              aria-current={activeApplication === application ? "page" : undefined}
              disabled={
                !unlocked ||
                !availableApplications.has(application) ||
                !starterOrganization ||
                starterOrganization.decision === "proposed"
              }
              onClick={() => {
                const sameApplication = activeApplication === application;
                if (sameApplication && application === "Projects") {
                  retirePendingNavigation({ cancelPendingLink: true });
                  if (projects === null && portfolio.failed) {
                    portfolio.retry();
                  } else if (projects !== null) {
                    clearTransientFeedback();
                  }
                  return;
                }
                retirePendingNavigation({ cancelPendingLink: true });
                if (application !== "Projects") {
                  editor.leaveProjects();
                  supersedePendingProjectCreations();
                  closeProjectComposer();
                }
                clearTransientFeedback();
                setActiveApplication(application);
              }}
            >
              {application}
            </Button>
          ))}
        </nav>
        <main ref={mainContentRef} id="main-content" className={classes.main} tabIndex={-1}>
          {viewState === "error" ? (
            <div role="alert">
              <p>Beacon could not verify the local session.</p>
              <Button appearance="primary" onClick={() => setSessionAttempt((value) => value + 1)}>
                Check again
              </Button>
            </div>
          ) : viewState === "loading" || !session || !capabilities ? (
            <p role="status">Checking local session</p>
          ) : session.phase === "unlocked" && !foregroundVerified ? (
            <section className={classes.attention} aria-labelledby="concealed-heading">
              <h1 id="concealed-heading" className={classes.heading}>
                Beacon is concealed
              </h1>
              <p className={classes.body}>Rechecking the local session before showing Workspace data.</p>
            </section>
          ) : session.phase === "operator_setup_required" ? (
            <section className={classes.attention} aria-labelledby="setup-heading">
              <h1 id="setup-heading" className={classes.heading}>
                Set up your operator account
              </h1>
              {recoveryKey ? (
                <RecoveryKeyStep
                  classes={classes}
                  recoveryKey={recoveryKey}
                  saved={recoverySaved}
                  busy={busy}
                  error={actionError}
                  onSavedChange={setRecoverySaved}
                  onFinish={finishSetup}
                />
              ) : (
                <>
                  <p className={classes.body}>
                    The Owner account stays on this computer. Your password and Recovery Key are
                    never sent to a cloud service.
                  </p>
                  <PasskeyNotice capabilities={capabilities} className={classes.methodNotice} />
                  <PasswordForm
                    classes={classes}
                    password={password}
                    confirmation={confirmation}
                    busy={busy}
                    error={actionError}
                    submitLabel="Create recovery key"
                    onPasswordChange={setPassword}
                    onConfirmationChange={setConfirmation}
                    onSubmit={submitSetup}
                  />
                </>
              )}
            </section>
          ) : session.phase === "locked" ? (
            <section className={classes.attention} aria-labelledby="locked-heading">
              <h1 id="locked-heading" className={classes.heading}>
                Welcome back
              </h1>
              <PasskeyNotice capabilities={capabilities} className={classes.methodNotice} />
              {recoveryMode ? (
                <form className={classes.form} onSubmit={submitRecovery}>
                  <Field label="Recovery Key" required>
                    <Input
                      aria-label="Recovery Key"
                      value={recoveryKey}
                      autoComplete="off"
                      onChange={(_, data) => setRecoveryKey(data.value)}
                      required
                    />
                  </Field>
                  <PasswordFields
                    password={password}
                    confirmation={confirmation}
                    onPasswordChange={setPassword}
                    onConfirmationChange={setConfirmation}
                  />
                  {actionError && <p className={classes.actionError}>{actionError}</p>}
                  <div className={classes.actions}>
                    <Button appearance="primary" type="submit" disabled={busy}>
                      Recover account
                    </Button>
                    <Button type="button" disabled={busy} onClick={() => setRecoveryMode(false)}>
                      Back
                    </Button>
                  </div>
                </form>
              ) : (
                <form className={classes.form} onSubmit={submitSignIn}>
                  <Field label="Password" required>
                    <Input
                      aria-label="Password"
                      type="password"
                      value={password}
                      autoComplete="current-password"
                      onChange={(_, data) => setPassword(data.value)}
                      required
                    />
                  </Field>
                  {actionError && <p className={classes.actionError}>{actionError}</p>}
                  <div className={classes.actions}>
                    <Button appearance="primary" type="submit" disabled={busy}>
                      Unlock Beacon
                    </Button>
                    <Button type="button" appearance="subtle" onClick={() => setRecoveryMode(true)}>
                      Use Recovery Key
                    </Button>
                  </div>
                </form>
              )}
            </section>
          ) : !starterOrganization || !workspaceVerifiedForReceipts ? (
            <p role="status">Loading Briefing</p>
          ) : starterOrganization.decision === "proposed" ? (
            <StarterOrganizationStep
              key={starterOrganization.proposalVersion}
              classes={classes}
              organization={starterOrganization}
              busy={busy}
              error={actionError}
              recovery={starterRecovery}
              onAccept={starterAction}
              onDiscard={() => void starterAction("discard")}
              onCheck={() => starterAction("check")}
            />
          ) : activeApplication === "Projects" ? (
            <>
              {projectsListFailure && (
                <p className={classes.actionError} role="alert">
                  {projectsListFailure.message}
                </p>
              )}
              <ProjectsWorkspace
                projects={projects}
                previousRows={portfolio.previousRows}
                listFailed={portfolio.failed}
                selectedProject={selectedProject}
                charterHistory={charterHistory}
                projectPolicy={projectPolicy}
                projectPolicyHistory={projectPolicyHistory}
                projectRepository={projectRepository}
                projectRepositoryHistory={projectRepositoryHistory}
                teams={teams}
                teamsCurrent={missionsProjectId === selectedProject?.id}
                missions={missions}
                linkedMissionId={linkedMissionId}
                residents={residents}
                creation={projectComposerOpen ? {
                  createdProjectName,
                  onEdited: () => { projectDraftRevision.current += 1; },
                  onUseEdits: () => setCreatedProjectName(null),
                } : null}
                editor={editor.view(adoptCurrentCharterForDraft)}
                preflight={preflight.view}
                preparingTeam={editor.preparingTeam}
                busy={busy || projectComposerBusy || editor.submitting}
                error={actionError}
                feedbackNotes={selectedProject ? projectNotes : [
                  ...projectNotes,
                  ...portfolio.earlierCreationNotes(creationErrorAttempt),
                ]}
                onCreate={() => {
                  retirePendingNavigation({ cancelPendingLink: true });
                  supersedePendingProjectCreations();
                  setSelectedProject(null);
                  setCharterHistory(null);
                  setProjectPolicy(null);
                  setProjectPolicyHistory(null);
                  setProjectRepository(null);
                  setProjectReadFailure("");
                  setLinkedMissionId(null);
                  retireProjectSelection();
                  setProjectRepositoryHistory(null);
                  setTeams(null);
                  setMissions(null);
                  setMissionsProjectId(null);

                  openProjectComposer();
                }}
                onCancelCreate={() => {
                  retirePendingNavigation({ cancelPendingLink: false });
                  supersedePendingProjectCreations();
                  closeProjectComposer();
                }}
                onOpenProject={(projectId) =>
                  void openProjectChoice({ origin: "portfolio", projectId })
                }
                onCloseProject={closeProject}
                projectReadFailure={projectReadFailure}
                onRetryProjectRead={retryProjectRead}
                onCopyObjectLink={(link) => void linkField.copy(link)}
                onSubmitProject={createProjectFromCharter}
                onReviseCharter={() => {
                  if (selectedProject) {
                    editor.open(charterEditor(selectedProject.charter));
                  }
                }}
                onCancelEditor={editor.close}
                onSubmitCharterRevision={publishCharterRevision}
                onOpenPolicyComposer={() => {
                  if (selectedProject) {
                    editor.open(policyEditor(selectedProject.charter.revision, projectPolicy));
                  }
                }}
                onSubmitProjectPolicy={(draft) => void publishTeamLeadPolicy(draft)}
                onOpenRepositoryComposer={() => {
                  if (selectedProject) {
                    editor.open(repositoryEditor(
                      selectedProject.charter.revision,
                      displayedBinding.current?.revision ?? projectRepository?.revision ?? 0,
                      projectRepository,
                    ));
                  }
                }}
                onSubmitProjectRepository={(draft) => void bindRepository(draft)}
                onPreflightChecks={() => void preflightChecks()}
                onOpenTeamComposer={() => void prepareTeamFormation()}
                onSubmitTeam={(draft) => void formProjectTeam(draft)}
                onOpenMissionComposer={() => {
                  if (selectedProject) {
                    editor.open(missionEditor(selectedProject.charter.revision));
                  }
                }}
                onSubmitMission={(draft) => void admitProjectMission(draft)}
                sampleInstallation={sampleInstallation}
                onRefreshProjects={() => {
                  if (verifiedWorkspace) portfolio.refresh(verifiedWorkspace);
                }}
              />
            </>
          ) : (
            <Briefing
              classes={classes}
              organization={starterOrganization}
              residents={residents}
              replacementKey={replacementKey}
              busy={busy}
              errors={briefingErrors}
              navigationNote={briefingNavigation}
              localModelDiscovery={localModelDiscovery}
              localModelActivations={localModelActivations}
              localModelReview={localModelReview}
              discoveringLocalModels={discoveringLocalModels}
              residentCapabilityCatalog={residentCapabilityCatalog}
              residentConfigurations={residentConfigurations}
              loadingResidentConfigurations={loadingResidentConfigurations}
              onCheckLocalModels={checkLocalModels}
              onReviewLocalModel={reviewLocalModel}
              onCancelLocalModelReview={() => setLocalModelReview(null)}
              onActivateLocalModel={activateReviewedLocalModel}
              onDeactivateLocalModel={deactivateActiveLocalModel}
              onReviewResidentConfigurations={reviewResidentConfigurations}
              onConfigureResident={saveResidentConfiguration}
              onClearResidentConfiguration={removeResidentConfiguration}
              onActivateResident={(resident) => changeResident(activateResident, resident)}
              onSuspendResident={(resident) => changeResident(suspendResident, resident)}
              onReactivateResident={(resident) => changeResident(reactivateResident, resident)}
              onRetireResident={(resident) => changeResident(retireResident, resident)}
              onRefreshResidents={refreshResidents}
              onOpenReceiptProject={openProjectFromReceipt}
              recentReceiptPage={recentReceiptPage}
              recentReceiptFreshness={recentReceiptFreshness}
              loadingRecentReceipts={loadingRecentReceipts}
              recentReceiptFailure={recentReceiptFailure}
              onRefreshReceipts={loadRecentReceipts}
              onLock={lockSession}
            />
          )}
        </main>
        <aside className={`${classes.inspector} desktop-inspector`} aria-labelledby="installation-heading">
          <h2 id="installation-heading" className={classes.inspectorHeading}>
            Installation
          </h2>
          <p className={classes.status}>
            Workspace access {unlocked ? "open" : "locked"}
          </p>
          <p className={classes.status}>External network activity off</p>
          {unlocked && (
            <>
              <h3 className={classes.themeHeading}>Session</h3>
              <form className={classes.settingsForm} onSubmit={saveSessionPolicy}>
                <Field label="Lock after inactivity" hint="Minutes, from 1 to 1,440">
                  <Input
                    aria-label="Lock after inactivity in minutes"
                    type="number"
                    min={1}
                    max={1440}
                    value={timeoutMinutes}
                    onChange={(_, data) => setTimeoutMinutes(data.value)}
                    required
                  />
                </Field>
                <Button type="submit" size="small" disabled={busy}>
                  Save timeout
                </Button>
              </form>
              {platformMonitor &&
                (platformMonitor.screenLock === "unavailable" ||
                  platformMonitor.suspend === "unavailable") && (
                  <p className={classes.monitorWarning} role="status">
                    Automatic OS lock monitoring is unavailable. Manual and inactivity locking
                    remain active.
                  </p>
                )}
              {platformMonitor &&
                platformMonitor.screenLock !== "unavailable" &&
                platformMonitor.suspend !== "unavailable" && (
                  <p className={classes.status}>
                    OS lock monitoring {platformMonitor.screenLock === "active" &&
                    platformMonitor.suspend === "active"
                      ? "active"
                      : "starting"}
                  </p>
                )}
              <LiveDataEncryptionStatus
                report={liveDataEncryption}
                busy={recheckingLiveDataEncryption}
                onRecheck={recheckLiveDataEncryption}
              />
            </>
          )}
          <h3 className={classes.themeHeading}>Appearance</h3>
          <div className={classes.themeControls} role="group" aria-label="Appearance">
            {themeChoices.map((choice) => (
              <Button
                key={choice.value}
                aria-label={choice.accessibleLabel}
                aria-pressed={themeChoice === choice.value}
                appearance={themeChoice === choice.value ? "primary" : "subtle"}
                size="small"
                onClick={() => setThemeChoice(choice.value)}
              >
                {choice.label}
              </Button>
            ))}
          </div>
          <h3 className={classes.themeHeading}>Beacon links</h3>
          <form
            className={classes.settingsForm}
            onSubmit={submitObjectLink}
            onBlur={() => {
              // Moving away, even briefly, retires only the pending focus transfer.
              missionJump.current = null;
            }}
          >
            <Field
              label="Beacon link"
              hint="Paste a link copied from a Project or Mission in this Installation."
            >
              <Input
                aria-label="Beacon link"
                value={linkField.input}
                onChange={(_, data) => {
                  missionJump.current = null;
                  linkField.edit(data.value);
                }}
              />
            </Field>
            <Button type="submit" size="small" disabled={!session || linkField.input.trim() === ""}>
              Open Beacon link
            </Button>
          </form>
          {linkField.message && <p role="status">{linkField.message}</p>}
          {linkField.earlierRefusal && (
            <p role="status">The earlier link did not open. {linkField.earlierRefusal}</p>
          )}
        </aside>
      </div>
    </FluentProvider>
  );
}

function describeObjectLinkOutcome(outcome: LinkOutcome): string {
  switch (outcome.outcome) {
    case "awaitSetup":
      return "Finish setup to open the saved Beacon link.";
    case "awaitUnlock":
      return "Unlock Beacon to open the saved Beacon link.";
    case "otherWorkspace":
      return "Refused: this Beacon link belongs to another Workspace.";
    case "absent":
      return `No ${outcome.missing === "project" ? "Project" : "Mission"} with that identity exists in this Workspace.`;
    case "notLoaded":
      return `Beacon has not evaluated ${outcome.awaiting} yet. The saved link will open after it loads.`;
    case "wrongScope":
      return "Refused: the Mission does not belong to the Project named by this Beacon link.";
    case "malformed":
      return `Beacon did not recognize that link (${outcome.reason.replaceAll("_", " ")}).`;
    case "open":
      return `Opening ${outcome.link.kind === "briefing" ? "Briefing" : outcome.link.kind === "project" ? "Project" : "Mission"}.`;
  }
}

type StyleClasses = ReturnType<typeof useStyles>;

const starterRoleLabels: Record<StarterRole, string> = {
  lead: "Lead",
  builder: "Builder",
  reviewer: "Reviewer",
  researcher: "Researcher",
};

function StarterOrganizationStep({
  classes,
  organization,
  busy,
  error,
  recovery,
  onAccept,
  onDiscard,
  onCheck,
}: {
  classes: StyleClasses;
  organization: StarterOrganizationView;
  busy: boolean;
  error: string;
  recovery: StarterRecovery | null;
  onCheck: () => Promise<void>;
  onAccept: (residents: StarterResidentDraft[]) => void;
  onDiscard: () => void;
}) {
  const [included, setIncluded] = useState<Record<StarterRole, boolean>>(() =>
    Object.fromEntries(
      organization.templates.map((template) => [template.role, template.recommended]),
    ) as Record<StarterRole, boolean>,
  );
  const [displayNames, setDisplayNames] = useState<Record<StarterRole, string>>({
    lead: "",
    builder: "",
    reviewer: "",
    researcher: "",
  });
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const selectedCount = Object.values(included).filter(Boolean).length;
  const [checking, setChecking] = useState(false);
  const held = recovery !== null;
  const checkButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (held) {
      setConfirmingDiscard(false);
      checkButton.current?.focus();
    }
  }, [held]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || held || confirmingDiscard || selectedCount === 0) return;
    onAccept(
      organization.templates
        .filter((template) => included[template.role])
        .map((template) => ({
          role: template.role,
          displayName: displayNames[template.role].trim() || null,
        })),
    );
  }

  return (
    <section className={classes.starterSection} aria-labelledby="starter-heading">
      <h1 id="starter-heading" className={classes.heading}>
        Build your starter organization
      </h1>
      <p className={classes.body}>
        Admission creates inactive identities only. It assigns no model, capability, budget or
        execution authority.
      </p>
      <section className={classes.staffing} aria-labelledby="sample-staffing-heading">
        <h2 id="sample-staffing-heading" className={classes.staffingHeading}>
          Sample Project staffing
        </h2>
        <p className={classes.roleDescription} role="status" aria-atomic="true">
          <strong>{selectedCount} selected.</strong>{" "}
          {selectedCount < 3 && `This example needs ${4 - selectedCount} more Residents to reach four.`}
          {selectedCount === 3 && (
            <>
              One independent duty is uncovered.{" "}
              {included.researcher ? "Add a fourth Resident." : "“Include Researcher” adds a fourth Resident."}
            </>
          )}
          {selectedCount === 4 && "Four can cover five duties only if the Lead can also build."}
        </p>
        <p className={classes.roleDescription}>
          The Lead needs separate qualifications and permission to build. Otherwise you need five
          qualified Residents. This one-time proposal offers four.
        </p>
        <p className={classes.roleDescription}>
          Three other Residents must test, review and judge, one duty each. None may author the work.
          Selecting a template assigns no duty and proves no qualification.
        </p>
      </section>
      <form aria-label="Starter Organization proposal" onSubmit={submit}>
        <div className={classes.roster}>
          {organization.templates.map((template) => {
            const label = starterRoleLabels[template.role];
            return (
              <div className={`${classes.rosterRow} starter-roster-row`} key={template.role}>
                <div className={classes.roleSummary}>
                  <Checkbox
                    checked={included[template.role]}
                    disabled={busy || held || confirmingDiscard}
                    label={`Include ${label}`}
                    onChange={(_, data) =>
                      setIncluded((current) => ({
                        ...current,
                        [template.role]: data.checked === true,
                      }))
                    }
                  />
                  <p className={classes.roleDescription}>{template.description}</p>
                </div>
                <Field
                  className={classes.rosterField}
                  label={`${label} Display Name`}
                  hint="Optional. Identity and authority stay the same."
                >
                  <Input
                    aria-label={`${label} Display Name`}
                    value={displayNames[template.role]}
                    maxLength={80}
                    disabled={!included[template.role] || busy || held || confirmingDiscard}
                    onChange={(_, data) =>
                      setDisplayNames((current) => ({
                        ...current,
                        [template.role]: data.value,
                      }))
                    }
                  />
                </Field>
              </div>
            );
          })}
        </div>
        {error && (
          <p className={classes.actionError} role="alert">
            {error}
          </p>
        )}
        <div className={classes.actions}>
          {held ? (
            <>
              <p className={classes.body} role="status">
                {checking
                  ? "Checking the Starter decision and Resident roster…"
                  : recovery === "unknown"
                    ? "The decision is uncertain. Check the saved record before trying again."
                    : recovery === "decided"
                      ? "Check the saved decision to continue."
                      : recovery.decision === "accepted"
                        ? "Residents were admitted. Check the saved roster to continue."
                        : "The proposal was discarded. Check the saved roster to continue."}
              </p>
              <Button
                ref={checkButton}
                type="button"
                disabledFocusable={busy}
                onClick={() => {
                  setChecking(true);
                  void onCheck().finally(() => setChecking(false));
                }}
              >
                Check Starter decision
              </Button>
            </>
          ) : confirmingDiscard ? (
            <>
              <Button type="button" appearance="primary" disabled={busy} onClick={onDiscard}>
                Confirm start without Residents
              </Button>
              <Button type="button" disabled={busy} onClick={() => setConfirmingDiscard(false)}>
                Keep proposal
              </Button>
            </>
          ) : (
            <>
              <Button appearance="primary" type="submit" disabled={busy || selectedCount === 0}>
                Admit selected Residents
              </Button>
              <Button type="button" disabled={busy} onClick={() => setConfirmingDiscard(true)}>
                Start without Residents
              </Button>
            </>
          )}
        </div>
        {confirmingDiscard && (
          <p className={classes.body} role="status">
            This closes the one-time proposal without creating any Residents.
          </p>
        )}
      </form>
    </section>
  );
}

// Teams and Missions are append-only for a selection. The paired read can
// observe a write before its own confirmation, or finish with an older snapshot.
function mergeProjectRows<T extends { id: string }>(
  current: T[] | null,
  incoming: T[],
  timestamp: (row: T) => number,
): T[] {
  if (!current?.length) return incoming;
  const rows = new Map(current.map((row) => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  return [...rows.values()].sort(
    (left, right) => timestamp(left) - timestamp(right) || left.id.localeCompare(right.id),
  );
}

function mergeProjectCharterHistory(
  current: ProjectCharter[] | null,
  entry: ProjectCharter,
): ProjectCharter[] {
  const existing = current ?? [];
  if (existing.some((item) => item.revision === entry.revision)) return existing;
  return [...existing, entry].sort((left, right) => left.revision - right.revision);
}

function mergeProjectRepositoryHistory(
  current: ProjectRepository[] | null,
  entry: ProjectRepository,
): ProjectRepository[] {
  const existing = current ?? [];
  if (existing.some((item) => item.revision === entry.revision)) return existing;
  return [...existing, entry].sort((left, right) => left.revision - right.revision);
}

function replaceLocalModelActivation(
  current: LocalModelActivation[] | null,
  replacement: LocalModelActivation,
): LocalModelActivation[] {
  return [
    ...(current ?? []).filter(
      (activation) =>
        activation.binding.endpoint !== replacement.binding.endpoint ||
        activation.binding.modelName !== replacement.binding.modelName,
    ),
    replacement,
  ].sort(
    (left, right) =>
      left.binding.modelName.localeCompare(right.binding.modelName) ||
      left.binding.endpoint.localeCompare(right.binding.endpoint),
  );
}

function replaceResidentConfiguration(
  current: ResidentConfiguration[] | null,
  replacement: ResidentConfiguration,
): ResidentConfiguration[] {
  return [
    ...(current ?? []).filter(
      (configuration) => configuration.residentId !== replacement.residentId,
    ),
    replacement,
  ].sort((left, right) => left.residentId.localeCompare(right.residentId));
}

function Briefing({
  classes,
  organization,
  residents,
  replacementKey,
  busy,
  errors,
  navigationNote,
  localModelDiscovery,
  localModelActivations,
  localModelReview,
  discoveringLocalModels,
  residentCapabilityCatalog,
  residentConfigurations,
  loadingResidentConfigurations,
  onCheckLocalModels,
  onReviewLocalModel,
  onCancelLocalModelReview,
  onActivateLocalModel,
  onDeactivateLocalModel,
  onReviewResidentConfigurations,
  onConfigureResident,
  onClearResidentConfiguration,
  onActivateResident,
  onSuspendResident,
  onReactivateResident,
  onRetireResident,
  onRefreshResidents,
  recentReceiptPage,
  recentReceiptFreshness,
  loadingRecentReceipts,
  recentReceiptFailure,
  onRefreshReceipts,
  onOpenReceiptProject,
  onLock,
}: {
  classes: StyleClasses;
  organization: StarterOrganizationView;
  residents: ResidentAgentView[] | null;
  replacementKey: string;
  busy: boolean;
  errors: string[];
  navigationNote: string;
  localModelDiscovery: LocalModelDiscoveryReport | null;
  localModelActivations: LocalModelActivation[] | null;
  localModelReview: LocalModelActivationReview | null;
  discoveringLocalModels: boolean;
  residentCapabilityCatalog: BeaconCapabilityDescriptor[] | null;
  residentConfigurations: ResidentConfiguration[] | null;
  loadingResidentConfigurations: boolean;
  onCheckLocalModels: () => void;
  onReviewLocalModel: (modelName: string, expectedDigest: string) => void;
  onCancelLocalModelReview: () => void;
  onActivateLocalModel: (
    review: LocalModelActivationReview,
    approvedFeatures: readonly ProviderFeature[],
  ) => void;
  onDeactivateLocalModel: (expectedActivationId: string) => void;
  onReviewResidentConfigurations: () => void;
  onConfigureResident: (
    residentId: string,
    expectedDecisionId: string | null,
    activationId: string,
    capabilities: readonly BeaconCapability[],
  ) => void;
  onClearResidentConfiguration: (
    residentId: string,
    expectedDecisionId: string,
  ) => void;
  onActivateResident: (resident: ResidentAgentView) => void;
  onSuspendResident: (resident: ResidentAgentView) => void;
  onReactivateResident: (resident: ResidentAgentView) => void;
  onRetireResident: (resident: ResidentAgentView) => void;
  onRefreshResidents: () => void;
  recentReceiptPage: RecentReceiptPage | null;
  recentReceiptFreshness: RecentReceiptFreshness;
  loadingRecentReceipts: boolean;
  recentReceiptFailure: string;
  onRefreshReceipts: () => void;
  onOpenReceiptProject: (projectId: string) => void;
  onLock: () => void;
}) {
  const [retirementCandidateId, setRetirementCandidateId] = useState<string | null>(null);
  const retirementCandidate =
    residents?.find((resident) => resident.id === retirementCandidateId) ?? null;
  const count = residents?.length ?? 0;
  return (
    <section className={classes.attention} aria-labelledby="briefing-heading">
      <h1 id="briefing-heading" className={classes.heading}>
        Briefing
      </h1>
      <p className={classes.body}>
        {organization.decision === "accepted"
          ? `${count} ${count === 1 ? "Resident" : "Residents"} in this Workspace`
          : "Starter organization skipped"}
      </p>
      {residents === null ? (
        <p role="status">Loading Residents</p>
      ) : count > 0 ? (
        <ul className={classes.briefingList} aria-label="Resident roster">
          {residents.map((resident) => (
            <li key={resident.id} className={classes.residentRow}>
              <span className={classes.residentSummary}>
                <span>
                  {starterRoleLabels[resident.role]}
                  {resident.displayName ? `: ${resident.displayName}` : ""}
                </span>
                <span className={classes.lifecycleStatus}>{resident.lifecycle}</span>
              </span>
              <span className={classes.residentActions}>
                {resident.lifecycle === "inactive" && (
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() => onActivateResident(resident)}
                  >
                    Activate
                  </Button>
                )}
                {resident.lifecycle === "active" && (
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() => onSuspendResident(resident)}
                  >
                    Suspend
                  </Button>
                )}
                {resident.lifecycle === "suspended" && (
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() => onReactivateResident(resident)}
                  >
                    Reactivate
                  </Button>
                )}
                {resident.lifecycle !== "retired" && (
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={busy}
                    onClick={() => setRetirementCandidateId(resident.id)}
                  >
                    Retire
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className={classes.body}>
        Lifecycle controls availability only. No Resident has execution authority yet.
      </p>
      <Button size="small" disabled={busy || residents === null} onClick={onRefreshResidents}>
        Refresh Residents
      </Button>
      <BriefingReceipts
        page={recentReceiptPage}
        freshness={recentReceiptFreshness}
        failure={recentReceiptFailure}
        loading={loadingRecentReceipts}
        disabled={busy}
        onRefresh={onRefreshReceipts}
        onOpenProject={onOpenReceiptProject}
      />
      {navigationNote && <p role="alert" className={classes.actionError}>{navigationNote}</p>}
      {retirementCandidate && (
        <section
          className={classes.retirementConfirm}
          role="alertdialog"
          aria-labelledby="retire-resident-heading"
          aria-describedby="retire-resident-description"
        >
          <h2 id="retire-resident-heading">Permanently retire this Resident?</h2>
          <p id="retire-resident-description">
            {retirementCandidate.displayName ?? starterRoleLabels[retirementCandidate.role]} cannot
            be reactivated after retirement. Its identity and history remain auditable.
          </p>
          <div className={classes.actions}>
            <Button
              appearance="primary"
              disabled={busy}
              onClick={() => {
                onRetireResident(retirementCandidate);
                setRetirementCandidateId(null);
              }}
            >
              Permanently retire
            </Button>
            <Button disabled={busy} onClick={() => setRetirementCandidateId(null)}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      <ResidentConfigurations
        residents={residents ?? []}
        catalog={residentCapabilityCatalog}
        configurations={residentConfigurations}
        activations={localModelActivations}
        busy={busy}
        loading={loadingResidentConfigurations}
        onLoad={onReviewResidentConfigurations}
        onConfigure={onConfigureResident}
        onClear={onClearResidentConfiguration}
      />
      <LocalModels
        report={localModelDiscovery}
        activations={localModelActivations}
        review={localModelReview}
        busy={busy || discoveringLocalModels}
        discovering={discoveringLocalModels}
        onRefresh={onCheckLocalModels}
        onReview={onReviewLocalModel}
        onCancelReview={onCancelLocalModelReview}
        onActivate={onActivateLocalModel}
        onDeactivate={onDeactivateLocalModel}
      />
      {replacementKey && (
        <>
          <p>A new one-time Recovery Key replaced the old key. Save it offline now.</p>
          <code className={classes.recoveryKey}>{replacementKey}</code>
        </>
      )}
      {errors.map((message) => (
        <p key={message} className={classes.actionError}>{message}</p>
      ))}
      <div className={classes.actions}>
        <Button onClick={onLock} disabled={busy}>
          Lock Beacon
        </Button>
      </div>
    </section>
  );
}

function PasskeyNotice({
  capabilities,
  className,
}: {
  capabilities: AuthenticationCapabilities;
  className: string;
}) {
  return (
    <div className={className}>
      <strong>Passkey preferred</strong>
      <div>
        {capabilities.passkey.reason === "unsupported_linux_webkitgtk"
          ? "Passkeys are not available on this Linux build. Use the same-machine password fallback."
          : "A native passkey adapter is not available in this build. Use the same-machine password fallback."}
      </div>
    </div>
  );
}

function PasswordFields({
  password,
  confirmation,
  onPasswordChange,
  onConfirmationChange,
}: {
  password: string;
  confirmation: string;
  onPasswordChange: (value: string) => void;
  onConfirmationChange: (value: string) => void;
}) {
  return (
    <>
      <Field label="Password" hint="Use at least 15 characters. Spaces and Unicode are welcome." required>
        <Input
          aria-label="Password"
          type="password"
          value={password}
          minLength={15}
          maxLength={1024}
          autoComplete="new-password"
          onChange={(_, data) => onPasswordChange(data.value)}
          required
        />
      </Field>
      <Field label="Confirm password" required>
        <Input
          aria-label="Confirm password"
          type="password"
          value={confirmation}
          minLength={15}
          maxLength={1024}
          autoComplete="new-password"
          onChange={(_, data) => onConfirmationChange(data.value)}
          required
        />
      </Field>
    </>
  );
}

function PasswordForm({
  classes,
  password,
  confirmation,
  busy,
  error,
  submitLabel,
  onPasswordChange,
  onConfirmationChange,
  onSubmit,
}: {
  classes: StyleClasses;
  password: string;
  confirmation: string;
  busy: boolean;
  error: string;
  submitLabel: string;
  onPasswordChange: (value: string) => void;
  onConfirmationChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  return (
    <form className={classes.form} onSubmit={onSubmit}>
      <PasswordFields
        password={password}
        confirmation={confirmation}
        onPasswordChange={onPasswordChange}
        onConfirmationChange={onConfirmationChange}
      />
      {error && <p className={classes.actionError}>{error}</p>}
      <div className={classes.actions}>
        <Button appearance="primary" type="submit" disabled={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function RecoveryKeyStep({
  classes,
  recoveryKey,
  saved,
  busy,
  error,
  onSavedChange,
  onFinish,
}: {
  classes: StyleClasses;
  recoveryKey: string;
  saved: boolean;
  busy: boolean;
  error: string;
  onSavedChange: (value: boolean) => void;
  onFinish: () => void;
}) {
  return (
    <>
      <p className={classes.body}>
        Save this one-time Recovery Key somewhere offline. Beacon stores only a verifier and cannot
        show this key again.
      </p>
      <code className={classes.recoveryKey}>{recoveryKey}</code>
      <Checkbox
        checked={saved}
        label="I saved this Recovery Key offline"
        onChange={(_, data) => onSavedChange(data.checked === true)}
      />
      {error && <p className={classes.actionError}>{error}</p>}
      <div className={classes.actions}>
        <Button appearance="primary" onClick={onFinish} disabled={!saved || busy}>
          Finish setup
        </Button>
      </div>
    </>
  );
}
