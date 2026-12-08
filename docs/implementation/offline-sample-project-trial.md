# Offline Sample Project trial on Linux

Run this from the root of a clean checkout on an x86-64 Linux host with Bash, standard GNU utilities (including realpath and sha256sum), and a working Docker Engine. The trial uses a virtual display, its own disposable Workspace and a loopback-only synthetic model metadata service. It does not need a desktop session, a real provider, Rust, Node, or a Python environment on the host.

## Prepare the two inputs

1. **Beacon AppImage.** Use the Linux AMD64 AppImage produced for Beacon commit `d83c7a9306d4f19e2eaa1b68e6279e17bef891fd`. The executable's SHA-256 must be `a791cfd15a84f3b99c3d4f44255ba980b5315079b5693d73af10cb1d821b4149`. A retained copy with that digest is sufficient. The original [CI build](https://github.com/Ayyitskevin/beacon/actions/runs/46781129443) uploaded the `beacon-linux-appimage` artifact with limited retention. When extracting the artifact, restore the executable bit with `chmod +x` on the AppImage. Point `APPIMAGE` at its absolute path.
2. **Diagnostic runtime.** Build the in-tree image recipe once on a connected preparation host. It installs Git and the libraries and tools the packaged desktop and its virtual display require. Run these commands from the checkout:

   ```sh
   docker build --platform linux/amd64 -t beacon-sample-project-trial:1 - < scripts/sample_project_trial/Dockerfile
   docker image inspect -f '{{.Id}}' beacon-sample-project-trial:1
   ```

   For a disconnected machine, copy the AppImage, the clean checkout, and a Docker image archive from the preparation host. Create the archive with `docker save -o diagnostic-image.tar beacon-sample-project-trial:1`, then use `docker load -i diagnostic-image.tar` on the replay host. Compare the loaded image ID with the full `sha256:…` ID recorded on the preparation host. If the image is already loaded locally, use its verified ID directly.

## Run and verify

If you received the prepared input directory, it contains the AppImage, `diagnostic-image.tar`, `runtime.id`, and their transfer checksums. From the checkout, set `INPUTS` to that directory's absolute path. Verify all three files and load the image offline:

```sh
(cd "$INPUTS" && sha256sum --check SHA256SUMS) &&
  docker load -i "$INPUTS/diagnostic-image.tar" &&
  test "$(docker image inspect -f '{{.Id}}' beacon-sample-project-trial:1)" = "$(cat "$INPUTS/runtime.id")"
```

Continue only after that check succeeds. Set the two variables below if you used the prepared directory. If you prepared the inputs yourself, use your own AppImage path and the full image ID from the previous section. Write the receipt outside the checkout to keep its working tree clean:

```sh
APPIMAGE="$INPUTS/Beacon_0.1.0_amd64.AppImage"
RUNTIME_ID="$(cat "$INPUTS/runtime.id")"
scripts/run-sample-project-trial "$APPIMAGE" "$RUNTIME_ID" > ../sample-project-receipt.json
```

Check the command's exit status as well as the receipt. The replay disables container networking and image pulls. Synthetic requests use only the container's loopback interface. The AppImage is the product under test. The checkout supplies the operator driver, synthetic fixture and verifier. Treat the first failed or unevaluated step as a stop.

A successful trial performs eight steps: owner setup and sign-in, Starter Organization admission and resident configuration, Sample Project installation, team/policy/mission setup, impact classification, completion, candidate preparation, and candidate byte readback. Setup and Starter admission use the desktop. Later steps use the packaged supervisor. At completion the readback condition is still unassessed; the preview token must match the token used to record completion.

The verifier correlates the admitted Mission and prepared candidate with the document read back from the product. It decodes the actual Base64 content, checks the reported byte lengths, and recomputes SHA-256 from those bytes. Compare the verifier's byte count, digest and verdict in the receipt. Newly created Mission and manifest identities can change the content hash between runs. A successful readback is not a Beacon Evaluation, publication, or native desktop qualification. The raw evidence and generated credentials belong inside the disposable container; retain only the summary.
