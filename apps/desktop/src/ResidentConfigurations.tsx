import {
  Button,
  Checkbox,
  Field,
  makeStyles,
  Select,
  shorthands,
  tokens,
} from "@fluentui/react-components";
import { type FormEvent, useState } from "react";

import type {
  BeaconCapability,
  BeaconCapabilityDescriptor,
  LocalModelActivation,
  ResidentAgentView,
  ResidentConfiguration,
  StarterRole,
} from "./session";
import { teamIneligibilityLabels } from "./teamEligibility";

const roleLabels: Record<StarterRole, string> = {
  lead: "Lead",
  builder: "Builder",
  reviewer: "Reviewer",
  researcher: "Researcher",
};

const roleSuggestions: Record<StarterRole, readonly BeaconCapability[]> = {
  lead: [
    "work.create_mission",
    "work.form_team",
    "work.coordinate_mission",
    "work.assign_work",
  ],
  builder: ["artifact.produce"],
  reviewer: ["artifact.evaluate"],
  researcher: ["evidence.develop"],
};

type ConfigurationAction =
  | { kind: "edit"; resident: ResidentAgentView; configuration?: ResidentConfiguration }
  | { kind: "clear"; resident: ResidentAgentView; configuration: ResidentConfiguration };

// The roster and the configuration query refresh independently. Either can
// reveal retirement first, even if the configuration decision did not change.
function isRetired(resident: ResidentAgentView, configuration?: ResidentConfiguration) {
  return resident.lifecycle === "retired" ||
    configuration?.ineligibilityReasons.includes("resident_retired") === true;
}

function sameEligibility(
  previous: ResidentConfiguration | undefined,
  current: ResidentConfiguration | undefined,
) {
  const before = previous?.ineligibilityReasons ?? [];
  const after = current?.ineligibilityReasons ?? [];
  return before.length === after.length && before.every((reason) => after.includes(reason));
}

function residentLabel(resident: ResidentAgentView, residents: readonly ResidentAgentView[]) {
  const name = resident.displayName ?? roleLabels[resident.role];
  const normalize = (value: string) => value.replace(/\s+/g, " ").toLowerCase();
  const sameName = residents.filter(
    (other) => normalize(other.displayName ?? roleLabels[other.role]) === normalize(name),
  );
  if (sameName.length === 1) return name;
  const prefix = resident.id.slice(0, 8);
  const collides = sameName.some(
    (other) => other.id !== resident.id && other.id.startsWith(prefix),
  );
  return `${name} · ${collides ? resident.id : prefix}`;
}

const useStyles = makeStyles({
  panel: {
    marginTop: tokens.spacingVerticalXXL,
    ...shorthands.padding(tokens.spacingVerticalL, 0),
    ...shorthands.borderTop(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    "& button": { flexShrink: 0 },
    "@media (max-width: 900px)": { flexWrap: "wrap" },
    columnGap: tokens.spacingHorizontalL,
  },
  heading: {
    marginTop: 0,
    marginBottom: tokens.spacingVerticalXS,
    fontSize: tokens.fontSizeBase500,
  },
  description: {
    marginTop: 0,
    color: tokens.colorNeutralForeground2,
  },
  list: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    paddingLeft: 0,
    listStyleType: "none",
  },
  resident: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) fit-content(48%)",
    "@media (max-width: 900px)": { gridTemplateColumns: "minmax(0, 1fr)" },
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalS,
    alignItems: "start",
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground3,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
  residentName: { margin: 0, fontSize: tokens.fontSizeBase400, overflowWrap: "anywhere" },
  identity: {
    margin: 0,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    overflowWrap: "anywhere",
    userSelect: "text",
  },
  status: { margin: 0, color: tokens.colorNeutralForeground2 },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    "& button": { overflowWrap: "anywhere" },
    gap: tokens.spacingHorizontalS,
  },
  editor: {
    gridColumn: "1 / -1",
    display: "grid",
    rowGap: tokens.spacingVerticalM,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
  capabilityList: {
    display: "grid",
    rowGap: tokens.spacingVerticalS,
    margin: 0,
    padding: 0,
    ...shorthands.border(0),
  },
  capability: { display: "grid" },
  capabilityDescription: {
    marginLeft: tokens.spacingHorizontalXXL,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  boundary: {
    margin: 0,
    ...shorthands.padding(tokens.spacingVerticalS, tokens.spacingHorizontalM),
    backgroundColor: tokens.colorNeutralBackground4,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
  confirmation: {
    overflowWrap: "anywhere",
    marginTop: tokens.spacingVerticalM,
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalM),
    ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorPaletteRedBorder1),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
});

export function ResidentConfigurations({
  residents,
  catalog,
  configurations,
  activations,
  busy,
  loading,
  onLoad,
  onConfigure,
  onClear,
}: {
  residents: readonly ResidentAgentView[];
  catalog: readonly BeaconCapabilityDescriptor[] | null;
  configurations: readonly ResidentConfiguration[] | null;
  activations: readonly LocalModelActivation[] | null;
  busy: boolean;
  loading: boolean;
  onLoad: () => void;
  onConfigure: (
    residentId: string,
    expectedDecisionId: string | null,
    activationId: string,
    capabilities: readonly BeaconCapability[],
  ) => void;
  onClear: (residentId: string, expectedDecisionId: string) => void;
}) {
  const classes = useStyles();
  const [action, setAction] = useState<ConfigurationAction | "changed" | null>(null);
  const [selectedActivationId, setSelectedActivationId] = useState("");
  const [selectedCapabilities, setSelectedCapabilities] = useState<BeaconCapability[]>([]);
  const ready = catalog !== null && configurations !== null && activations !== null;
  // Refresh Residents reloads configurations without reloading activations.
  // Loss of an exact activation applies to every row that could select it.
  const unavailable = new Set(
    configurations
      ?.filter((item) => item.ineligibilityReasons.includes("model_activation_unavailable"))
      .map((item) => item.binding?.activationId),
  );
  const compatibleActivations = (activations ?? []).filter(
    (activation) =>
      activation.state === "active" &&
      activation.approvedFeatures.includes("completion") &&
      !unavailable.has(activation.id),
  );
  // A refreshed row may have identical settings but a different predecessor.
  // Discard a stale action permanently, even if the original row later returns.
  const pending = action && action !== "changed" ? action : null;
  const target = residents.find((resident) => resident.id === pending?.resident.id);
  const prior = configurations?.find((item) => item.residentId === pending?.resident.id);
  const activationAvailable = compatibleActivations.some(
    (activation) => activation.id === selectedActivationId,
  );
  if (
    pending &&
    !loading &&
    (!ready ||
      !target ||
      isRetired(target, prior) ||
      target.latestDecisionId !== pending.resident.latestDecisionId ||
      prior?.id !== pending.configuration?.id ||
      !sameEligibility(pending.configuration, prior) ||
      (pending.kind === "clear"
        ? prior?.state !== "configured"
        : (selectedActivationId !== "" && !activationAvailable)))
  ) {
    setAction("changed");
  }

  function beginEditing(resident: ResidentAgentView, configuration?: ResidentConfiguration) {
    const binding = configuration?.state === "configured" ? configuration.binding : null;
    const existingActivation = binding
      ? compatibleActivations.find((activation) => activation.id === binding.activationId)
      : null;
    setSelectedActivationId(
      binding ? existingActivation?.id ?? "" : compatibleActivations[0]?.id ?? "",
    );
    setSelectedCapabilities(
      binding ? [...binding.capabilities] : [...roleSuggestions[resident.role]],
    );
    setAction({ kind: "edit", resident, configuration });
  }

  function submitConfiguration(event: FormEvent) {
    event.preventDefault();
    if (
      busy ||
      loading ||
      pending?.kind !== "edit" ||
      !activationAvailable ||
      selectedCapabilities.length === 0
    ) {
      return;
    }
    onConfigure(
      pending.resident.id,
      pending.configuration?.id ?? null,
      selectedActivationId,
      selectedCapabilities,
    );
    setAction(null);
  }

  return (
    <section className={classes.panel} aria-labelledby="resident-configuration-heading">
      <div className={classes.header}>
        <div>
          <h2 id="resident-configuration-heading" className={classes.heading}>
            Resident configuration
          </h2>
          <p className={classes.description}>
            Bind each Resident to one approved local-model activation and an explicit Capability
            set. This makes a Resident eligible for Team formation; it does not grant execution
            authority.
          </p>
        </div>
        <Button size="small" disabled={busy || loading} onClick={onLoad}>
          {ready ? "Refresh configurations" : "Review Resident configurations"}
        </Button>
      </div>
      {action === "changed" && (
        <p role="alert">
          The Resident, configuration or model changed. Review the current details and start again.
        </p>
      )}
      {loading ? (
        <p role="status">Loading Resident configurations</p>
      ) : !ready ? (
        <p className={classes.status}>Not reviewed yet</p>
      ) : residents.length === 0 ? (
        <p className={classes.status}>No Residents are available to configure.</p>
      ) : (
        <ul className={classes.list} aria-label="Resident configurations">
          {residents.map((resident) => {
            const label = residentLabel(resident, residents);
            const identityId = `resident-configuration-${resident.id}`;
            const configuration = configurations.find(
              (item) => item.residentId === resident.id,
            );
            const configured = configuration?.state === "configured";
            const retired = isRetired(resident, configuration);
            const canEdit = !retired && compatibleActivations.length > 0;
            return (
              <li key={resident.id} className={classes.resident}>
                <div>
                  <h3 className={classes.residentName}>{label}</h3>
                  <p className={classes.status}>{configurationStatus(configuration)}</p>
                  <p id={identityId} className={classes.identity}>
                    Resident ID <code>{resident.id}</code>
                    <br />
                    {configuration ? (
                      <>
                        Last decision <code>{configuration.id}</code>
                      </>
                    ) : (
                      "No prior decision"
                    )}
                  </p>
                </div>
                <div className={classes.actions}>
                  {!retired && (
                    <Button
                      size="small"
                      aria-describedby={identityId}
                      disabled={busy || !canEdit}
                      onClick={() => beginEditing(resident, configuration)}
                    >
                      {configured ? `Edit ${label}` : `Configure ${label}`}
                    </Button>
                  )}
                  {configured && !retired && (
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={busy}
                      aria-describedby={identityId}
                      onClick={() =>
                        setAction({ kind: "clear", resident, configuration })
                      }
                    >
                      Clear configuration for {label}
                    </Button>
                  )}
                </div>
                {!canEdit && !retired && (
                  <p className={classes.status}>
                    Activate a local model with completion approved before configuring this
                    Resident.
                  </p>
                )}
                {pending?.kind === "edit" && pending.resident.id === resident.id && (
                  <form
                    className={classes.editor}
                    onSubmit={submitConfiguration}
                  >
                    <p className={classes.status}>
                      These role-based suggestions are not authority. Review and confirm every
                      Capability.
                    </p>
                    <Field label={`Local model for ${label}`}>
                      <Select
                        aria-label={`Local model for ${label}`}
                        value={selectedActivationId}
                        onChange={(_, data) => setSelectedActivationId(data.value)}
                      >
                        {!selectedActivationId && <option value="">Choose a local model</option>}
                        {compatibleActivations.map((activation) => (
                          <option key={activation.id} value={activation.id}>
                            {activation.binding.modelName}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <fieldset className={classes.capabilityList}>
                      <legend>Capabilities for {label}</legend>
                      {catalog.map((descriptor) => (
                        <div key={descriptor.capability} className={classes.capability}>
                          <Checkbox
                            label={descriptor.label}
                            checked={selectedCapabilities.includes(descriptor.capability)}
                            onChange={(_, data) =>
                              setSelectedCapabilities(
                                data.checked
                                  ? catalog
                                      .map((item) => item.capability)
                                      .filter(
                                        (capability) =>
                                          capability === descriptor.capability ||
                                          selectedCapabilities.includes(capability),
                                      )
                                  : selectedCapabilities.filter(
                                      (capability) => capability !== descriptor.capability,
                                    ),
                              )
                            }
                          />
                          <span className={classes.capabilityDescription}>
                            {descriptor.description}
                          </span>
                        </div>
                      ))}
                    </fieldset>
                    <p className={classes.boundary}>
                      Budget boundary: <strong>No spend</strong>. Configuration cannot authorize
                      purchases, external effects, or model execution.
                    </p>
                    <div className={classes.actions}>
                      <Button
                        type="submit"
                        appearance="primary"
                        aria-describedby={identityId}
                        disabled={busy || !activationAvailable || selectedCapabilities.length === 0}
                      >
                        Save Resident configuration
                      </Button>
                      <Button disabled={busy} onClick={() => setAction(null)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!loading && pending?.kind === "clear" && target && (
        <section
          className={classes.confirmation}
          role="alertdialog"
          aria-labelledby="clear-resident-configuration-heading"
          aria-describedby="clear-resident-configuration-description clear-resident-target"
        >
          <h3 id="clear-resident-configuration-heading">
            Clear this Resident configuration?
          </h3>
          <p id="clear-resident-configuration-description">
            {residentLabel(target, residents)} will immediately become
            ineligible for new Team formation. The decision history remains auditable.
          </p>
          <p id="clear-resident-target" className={classes.identity}>
            Resident ID <code>{pending.resident.id}</code>
            <br />
            Last decision <code>{pending.configuration.id}</code>
          </p>
          <div className={classes.actions}>
            <Button
              appearance="primary"
              aria-describedby="clear-resident-target"
              disabled={busy}
              onClick={() => {
                onClear(pending.resident.id, pending.configuration.id);
                setAction(null);
              }}
            >
              Clear Resident configuration
            </Button>
            <Button disabled={busy} onClick={() => setAction(null)}>
              Cancel
            </Button>
          </div>
        </section>
      )}
    </section>
  );
}

function configurationStatus(configuration: ResidentConfiguration | undefined): string {
  if (!configuration) return "Not configured; not eligible for Team formation";
  if (configuration.state === "cleared") {
    return "Cleared; not eligible for Team formation";
  }
  if (configuration.eligibleForTeam) return "Eligible for Team formation";
  return `Configured; not eligible for Team formation (${configuration.ineligibilityReasons
    .map((reason) => teamIneligibilityLabels[reason])
    .join(", ")})`;
}
