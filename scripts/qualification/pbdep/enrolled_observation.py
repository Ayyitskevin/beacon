"""Supervisor entry point for a single independently enrolled fixture observation."""

from contextlib import contextmanager

from . import fixture_reader, runtime, whole_program


@contextmanager
def open_observer(
    enrollment,
    *,
    worker_sha256,
    anchor_fd,
    root_fd,
    terminal_fd=None,
    on_read_started=None,
    on_settled=None,
):
    """Set up before admitting a consumer. Only the supervisor supplies these handles."""
    runtime.need(type(worker_sha256) is str and runtime.HEX.fullmatch(worker_sha256), "worker_pin")
    with fixture_reader.start(
        enrollment,
        anchor_fd=anchor_fd,
        root_fd=root_fd,
        terminal_fd=terminal_fd,
        worker_sha256=worker_sha256,
    ) as reader:

        def observe(manifest, data, *, request_id, reference, phase_binding_raw, expected=None):
            # A mismatch or error consumes this one-use scope on every return path.
            try:
                whole_program.validate_phase_data(
                    data.get("phase"),
                    data,
                    reference=reference,
                    phase_binding_raw=phase_binding_raw,
                )
                runtime.keys(manifest, ("schema_version", "source_root", "subject_head", "files"))
                runtime.need(
                    manifest["schema_version"] == "phase-b.source-manifest.v1"
                    and manifest["subject_head"] == data["subject_head"]
                    and manifest["source_root"] == data["source_root"] == enrollment.root_path
                    and runtime.digest(runtime.encode(manifest))
                    == data["manifest_sha256"]
                    == enrollment.manifest_sha256,
                    "dependency_source_join",
                )
                binding = {
                    "raw_token": enrollment.raw_token,
                    "canonical_relative": enrollment.canonical_relative,
                    "source_sha256": enrollment.expected_sha256,
                }
                runtime.need(
                    data["dep_tokens"] == [enrollment.raw_token]
                    and data["dep_bindings"] == [binding]
                    and manifest["files"]
                    == {enrollment.canonical_relative: enrollment.expected_sha256},
                    "dependency_enrollment_join",
                )
                mapping = whole_program.validate_dependency_bindings(
                    data["dep_tokens"],
                    data["dep_binding_schema"],
                    data["dep_bindings"],
                    sources=manifest["files"],
                )
                reply = reader.read(request_id, on_read_started=on_read_started)
                runtime.need(
                    reply["settlement"] == {"worker_exit": 0, "response_eof": True},
                    "reader_settlement",
                )
                if on_settled is not None:
                    on_settled(
                        {
                            "pid": reader.pid,
                            "subject": dict(reply["subject"]),
                            "confinement": dict(reply["confinement"]),
                            **reply["settlement"],
                        }
                    )
                if reply["outcome"] == "refused":
                    raise runtime.Stop(
                        reply["reason"],
                        provenance=reply["provenance"] or "deliberate-contract",
                        refusal_context=reply["context"],
                    )
                observation = reply["observation"]
                runtime.need(
                    observation["raw_token"] == enrollment.raw_token
                    and observation["canonical_relative"] == enrollment.canonical_relative
                    and observation["manifest_sha256"] == enrollment.manifest_sha256,
                    "dependency_enrollment_join",
                )
                directories = {}
                for directory in observation["traversed"]:
                    name = directory["path"].removeprefix(enrollment.root_path + "/")
                    runtime.need(
                        name not in directories or directories[name] == directory,
                        "dependency_directory_drift",
                    )
                    directories[name] = directory
                result = {
                    "schema_version": "phase-b.dep-observation.v1",
                    "source_root": observation["root"],
                    "subject_head": data["subject_head"],
                    "manifest_sha256": enrollment.manifest_sha256,
                    "dep_binding_schema": data["dep_binding_schema"],
                    "dep_bindings_sha256": mapping["dep_bindings_sha256"],
                    "directories": directories,
                    "files": {enrollment.canonical_relative: observation["file"]},
                }
                whole_program.validate_dependency_observation(
                    result, data=data, sources=manifest["files"]
                )
                runtime.need(expected is None or result == expected, "dependency_observation_drift")
            except BaseException as primary:
                try:
                    reader.close()
                except BaseException as cleanup_error:
                    raise BaseExceptionGroup(
                        "fixture observation and cleanup failed", [primary, cleanup_error]
                    ) from None
                raise
            reader.close()
            return result

        yield observe
