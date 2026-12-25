# Getting Remote Audio into winget

Only the **first** version is submitted by hand. After that the `winget-submit`
job in `.github/workflows/release.yml` opens the pull request at every release,
because `wingetcreate update` edits manifests that already exist upstream — it
cannot create a package that has never been there.

Current status: nothing is published yet. The first attempt,
[#411865](https://github.com/microsoft/winget-pkgs/pull/411865), was closed on
2026-08-05 without merging: the manifests were not under a `<version>/` folder,
and v0.2.0 was close. The next submission is a new pull request after v0.2.0 is
out, under the identifier used in this folder (that attempt was named
`ishizakahiroshi.AudioRemote`). Until it is merged, `winget install` finds
nothing and `WINGET_PKGS_TOKEN` has no use.

## What is in this folder

Three files, which is what winget's schema 1.6 requires for one version:

| File | Holds |
|---|---|
| `ishizakahiroshi.RemoteAudio.yaml` | the version and which locale is the default |
| `ishizakahiroshi.RemoteAudio.installer.yaml` | the download URL, its SHA256, and how to unpack it |
| `ishizakahiroshi.RemoteAudio.locale.en-US.yaml` | everything a person reads: name, description, licence, links |

They are the master copy. The ones users install from live in
`microsoft/winget-pkgs`; these stay here so the package can be rebuilt from the
repository that produces it.

## Before submitting

```powershell
# winget expects a directory containing only the three YAML manifests. This
# repository also keeps SUBMITTING.md beside them, so validate a YAML-only copy.
$manifestDir = Join-Path $env:TEMP ("audioremote-winget-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $manifestDir | Out-Null
Copy-Item .\packaging\winget\*.yaml $manifestDir
winget validate --manifest $manifestDir
```

To install from the local files as a rehearsal, winget needs a setting turned on
first, and that needs an elevated prompt:

```powershell
winget settings --enable LocalManifestFiles   # run as administrator, once
winget install --manifest $manifestDir
```

Run the commands in the same PowerShell session so `$manifestDir` still points
to the YAML-only copy. The repository copy is deliberately kept beside this
guide and is not itself a valid `--manifest` directory.

This is a machine-wide switch that lets winget install from any local manifest,
so leave it off unless you are actually testing packages. Without it, the check
that matters can still be done directly:

```powershell
# the URL resolves, and its hash is the one the manifest claims
$url = 'https://github.com/ishizakahiroshi/RemoteAudio/releases/download/v0.1.0/audioremote-win32-x64.zip'
Invoke-WebRequest $url -OutFile $env:TEMP\ar.zip
(Get-FileHash $env:TEMP\ar.zip -Algorithm SHA256).Hash
```

## The first submission

1. Fork `microsoft/winget-pkgs`.
2. Copy the three files to
   `manifests/i/ishizakahiroshi/RemoteAudio/<version>/` in the fork — the path
   is derived from the identifier and is not optional.
3. Open a pull request against `microsoft/winget-pkgs`.
4. Their bots validate the manifest, install the package in a sandbox and run
   the smoke test. Expect a day or two.

## After it is merged

Add a repository secret so the release workflow can take over:

- **Name**: `WINGET_PKGS_TOKEN`
- **Value**: a GitHub personal access token with `public_repo` scope, on the
  account that owns the winget-pkgs fork

The workflow skips the winget channel entirely when the secret is absent, so
releases keep working until you add it.

## When the exe inside the zip is renamed (v0.2)

`wingetcreate update` changes the URL and the hash and keeps everything else
from the newest manifest in winget-pkgs — including `NestedInstallerFiles`,
which names the file winget runs from the zip. v0.1.0 shipped
`audioremote.exe`; v0.2 ships `RemoteAudio.exe`. An automatic update would
point winget at a file the zip no longer has.

The `winget-submit` job checks this first: when the zip lacks the file the
newest winget-pkgs manifest names, it skips with a warning instead of opening
the pull request. That version is submitted by hand, the same way as the first
one:

1. In `ishizakahiroshi.RemoteAudio.installer.yaml`, set `PackageVersion`, the
   `InstallerUrl`, the `InstallerSha256` (from the release's `SHA256SUMS.txt`)
   and `ReleaseDate`, and change `RelativeFilePath` to `RemoteAudio.exe`. Keep
   `PortableCommandAlias: audioremote`, so the command people type does not
   change. Update `PackageVersion` in the other two files too.
2. Validate and submit as in "Before submitting" and "The first submission",
   into `manifests/i/ishizakahiroshi/RemoteAudio/<version>/`.

Once that version is merged, later releases update automatically again.

## Things that will bite

- **The identifier is permanent.** `ishizakahiroshi.RemoteAudio` cannot be
  renamed later without publishing a new package and orphaning the old one.
- **Prereleases are excluded on purpose.** `winget install` with no version
  argument takes the newest manifest, so an `-rc` published here would be handed
  to everyone who typed the plain command. The workflow skips any tag containing
  a hyphen.
- **The hash is copied from the release's `SHA256SUMS.txt`, never recomputed.**
  Two places claiming to know the digest is two places that can disagree.
- **The exe is unsigned.** winget accepts it, but SmartScreen still warns on
  first run. That is a code-signing question, not a packaging one.
