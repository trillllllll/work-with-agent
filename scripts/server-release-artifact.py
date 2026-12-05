#!/usr/bin/env python3
"""Pack and verify the Dovun Linux application layer. No network or Docker access."""

import argparse
import gzip
import hashlib
import io
import json
import re
import subprocess
import sys
import tarfile
from pathlib import Path

MIB = 1024 * 1024
MAX_ARCHIVE = 32 * MIB
MAX_TAR = 64 * MIB
MANIFEST = "manifest.json"
PACKAGES = ("package.json", "server/package.json", "client/package.json")
RUNTIME_PATHS = {
    ".dockerignore", "docker-compose.yml", "server/Dockerfile",
    "server/Dockerfile.dockerignore", "server/.dockerignore",
    "scripts/reconcile-workspaces.mjs", "scripts/verify-workspace-files.mjs",
}
SCHEMA = "server/prisma/schema.prisma"
PROOF_SCHEMA = "dovun-dependency-proof/1"
PROOF_COVERED_CHANGES = ("package.json", "package-lock.json")
LIFECYCLE_SCRIPTS = ("preinstall", "install", "postinstall", "prepare", "prepublish")
CLOSURE_DIGESTS = ("packages_sha256", "hidden_locks_sha256", "native_addons_sha256",
                   "prisma_generated_client_sha256", "prisma_engines_tree_sha256")
PRISMA_HEADER = re.compile(
    rb'\s*generator\s+client\s*\{\s*provider\s*=\s*"prisma-client-js"\s*\}'
    rb'\s*datasource\s+db\s*\{\s*provider\s*=\s*"sqlite"'
    rb'\s*url\s*=\s*env\("DATABASE_URL"\)\s*\}'
)
PRISMA_PATH = re.compile(r"server/prisma/(?:schema\.prisma|migrations/(?:migration_lock\.toml|[0-9]{14}_[A-Za-z0-9_-]+/migration\.sql))")
CLIENT_ASSET = re.compile(r"client-dist/assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|wasm|png|svg|woff2?)")
PDF_ASSET = re.compile(
    r"client-dist/pdfjs/[0-9]+\.[0-9]+\.[0-9]+/"
    r"(?:cmaps/(?:[A-Za-z0-9_-]+\.bcmap|LICENSE)|"
    r"standard_fonts/(?:[A-Za-z0-9_-]+\.(?:pfb|ttf)|LICENSE_[A-Z0-9_]+)|"
    r"wasm/(?:[A-Za-z0-9_-]+\.wasm|LICENSE_[A-Z0-9_]+|"
    r"jbig2_nowasm_fallback\.js|openjpeg_nowasm_fallback\.js|quickjs-eval\.js))"
)
DOCKERFILE = b"""ARG BASE_IMAGE
FROM $BASE_IMAGE
USER root
WORKDIR /app
RUN rm -rf /app/server/dist /app/client-dist /app/server/prisma
COPY server/dist server/dist
COPY server/prisma server/prisma
COPY client-dist client-dist
COPY package.json package.json
COPY server/package.json server/package.json
RUN cd /app/server && PRISMA_GENERATE_SKIP_AUTOINSTALL=1 ../node_modules/.bin/prisma generate --schema prisma/schema.prisma
"""


class ReleaseError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def git(*args):
    return subprocess.check_output(["git", *args])


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def blob(revision, path):
    return git("show", f"{revision}:{path}")


def tree(revision):
    require(git("rev-parse", "--verify", f"{revision}^{{commit}}").decode().strip() == revision,
            f"Unknown or non-commit revision: {revision}")
    return {
        name.decode(): metadata.split()[0] for metadata, name in
        (entry.split(b"\t", 1) for entry in git("ls-tree", "-rz", "--full-tree", revision).split(b"\0") if entry)
    }


def runtime_inputs(revision, paths):
    require("server/Dockerfile" in paths, f"Missing runtime Dockerfile at {revision}")
    inputs = {}
    for path in PACKAGES:
        package = json.loads(blob(revision, path))
        package.pop("version", None)
        inputs[path] = package

    # Prisma CLI is installed separately by the runtime Dockerfile. Include the
    # whole lock to catch devOptional and resolution changes that can affect it.
    lock = json.loads(blob(revision, "package-lock.json"))
    lock.pop("version", None)
    for workspace in ("", "server", "client"):
        lock["packages"][workspace].pop("version", None)
    inputs["package-lock.json"] = lock

    for path in paths:
        name = path.rsplit("/", 1)[-1]
        if (path in RUNTIME_PATHS or name == ".npmrc" or name.startswith("prisma.config.")
                or "/.config/prisma." in f"/{path}"):
            inputs[path] = sha256(blob(revision, path))

    schema = blob(revision, SCHEMA)
    header = PRISMA_HEADER.match(schema)
    require(header, f"Unsupported Prisma generator or datasource at {revision}; stop thin release")
    schema_body = re.sub(rb'"(?:[^"\\]|\\.)*"|//[^\n]*', b"", schema[header.end():])
    require(not re.search(rb"\b(?:generator|datasource)\b", schema_body),
            f"Unsupported Prisma generator or datasource at {revision}; stop thin release")
    inputs["Prisma generator and datasource"] = header.group().decode().strip()
    return inputs


def digest_pairs(pairs):
    if not pairs:
        return sha256(b"")
    return sha256("\n".join(f"{key}|{pairs[key]}" for key in sorted(pairs)).encode())


def closure_digest(inventory):
    packages = inventory["packages"]
    identities = "\n".join(f"{location}|{meta.get('name')}@{meta.get('version')}"
                           for location, meta in sorted(packages.items())).encode()
    prisma = inventory.get("prisma") or {}
    stats = inventory.get("stats") or {}
    meta = inventory.get("meta") or {}
    return {
        "packages": len(packages), "package_json_missing": sorted(inventory.get("packageJsonMissing") or []),
        "files": stats.get("files"), "bytes": stats.get("bytes"),
        "packages_sha256": sha256(identities),
        "hidden_locks_sha256": digest_pairs(inventory.get("hiddenLocks") or {}),
        "native_addons_sha256": digest_pairs(inventory.get("nativeAddons") or {}),
        "prisma_cli": prisma.get("cli"), "prisma_client": prisma.get("client"),
        "prisma_engines_package": prisma.get("enginesPackage"),
        "prisma_generated_client_sha256": digest_pairs(prisma.get("generatedClient") or {}),
        "prisma_engines_tree_sha256": digest_pairs(prisma.get("engines") or {}),
        "node": meta.get("node"), "npm": meta.get("npm"), "platform": meta.get("platform"),
    }


def allow_proof_delta(base, target):
    before, after = json.loads(blob(base, "package.json")), json.loads(blob(target, "package.json"))

    def stripped(package):
        return {key: value for key, value in package.items()
                if key not in ("version", "devDependencies", "scripts")}

    require(stripped(before) == stripped(after),
            "package.json changed beyond devDependencies and scripts; stop thin release regardless of proof")

    def lifecycle(package):
        return {key: (package.get("scripts") or {}).get(key) for key in LIFECYCLE_SCRIPTS}

    require(lifecycle(before) == lifecycle(after),
            "Install lifecycle scripts changed; stop thin release regardless of proof")

    before_lock = json.loads(blob(base, "package-lock.json"))
    after_lock = json.loads(blob(target, "package-lock.json"))
    require(before_lock.get("lockfileVersion") == after_lock.get("lockfileVersion"),
            "package-lock lockfileVersion changed; stop thin release regardless of proof")
    for key in sorted(before_lock["packages"].keys() | after_lock["packages"].keys()):
        entry, updated = before_lock["packages"].get(key), after_lock["packages"].get(key)
        if entry == updated:
            continue
        if key in ("", "server", "client"):

            def workspace(package):
                return {field: value for field, value in package.items()
                        if field != "version" and not (key == "" and field == "devDependencies")}

            require(entry is not None and updated is not None and workspace(entry) == workspace(updated),
                    f"Workspace lock entry changed beyond dev manifest fields: {key}")
            continue
        marked = updated if updated is not None else entry
        require(marked.get("dev") or marked.get("devOptional"),
                f"Production lock entry changed; stop thin release regardless of proof: {key}")


def read_json(path):
    with Path(path).open("rb") as handle:
        return json.loads(handle.read())


def require_closure_digests(closure, label):
    for field in CLOSURE_DIGESTS:
        require(bool(re.fullmatch(r"[0-9a-f]{64}", str(closure.get(field) or ""))),
                f"Dependency proof {label} is missing a valid {field}")


def validate_dependency_proof(dep_proof, target, base, image, changed):
    require(set(changed) <= set(PROOF_COVERED_CHANGES),
            "Dependency proof does not cover runtime input changes: " + ", ".join(changed))
    receipt = read_json(dep_proof)
    require(receipt.get("schema") == PROOF_SCHEMA, "Unsupported dependency proof schema")
    require(receipt.get("verdict") == "identical", "Dependency proof verdict is not identical")
    require(receipt.get("platform") == "linux/amd64", "Dependency proof platform is not linux/amd64")
    for field, expected in (("target_sha", target), ("base_sha", base), ("base_image_id", image)):
        require(receipt.get(field) == expected, f"Dependency proof {field} does not match this release")

    experiment = receipt.get("controlled_experiment") or {}
    closures = {name: experiment.get(name) for name in ("base_commit_closure", "target_commit_closure")}
    require(experiment.get("identical") is True, "Controlled install comparison did not prove identical closures")
    require(closures["base_commit_closure"] == closures["target_commit_closure"],
            "Controlled install closures differ")
    for name, closure in closures.items():
        require_closure_digests(closure, name)

    live = receipt.get("live_probe") or {}
    require(live.get("image_id") == image, "Dependency proof does not anchor the live baseline image")
    closure = live.get("closure") or {}
    require_closure_digests(closure, "live_probe.closure")

    stem = Path(dep_proof).with_suffix("")
    anchors = (
        ("controlled_experiment.base_commit_closure",
         stem.with_name(stem.name + ".controlled-base.inventory.json"), closures["base_commit_closure"]),
        ("controlled_experiment.target_commit_closure",
         stem.with_name(stem.name + ".controlled-target.inventory.json"), closures["target_commit_closure"]),
        ("live_probe.closure", stem.with_name(stem.name + ".inventory.json"), closure),
    )
    for label, path, expected in anchors:
        require(path.is_file(), f"Missing inventory anchor for {label}: {path.name}")
        require(closure_digest(read_json(path)) == expected, f"Inventory anchor does not match {label}")


def release(target, base, image, dep_proof=None):
    require(re.fullmatch(r"[0-9a-f]{40}", target) and re.fullmatch(r"[0-9a-f]{40}", base),
            "Target and baseline must be full lowercase commit SHAs")
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", image), "Baseline must have a verified local Docker image ID")
    target_paths, base_paths = tree(target), tree(base)
    require(subprocess.run(["git", "merge-base", "--is-ancestor", base, target], check=False).returncode == 0,
            "Baseline must be an ancestor of the target")
    before, after = runtime_inputs(base, base_paths), runtime_inputs(target, target_paths)
    changed = sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))
    if changed:
        if dep_proof is None:
            require(False, "Runtime inputs changed; stop thin release: " + ", ".join(changed))
        allow_proof_delta(base, target)
        validate_dependency_proof(dep_proof, target, base, image, changed)

    committed = {path: path for path in PACKAGES[:2]}
    emitted = set()
    for path, mode in target_paths.items():
        if path.startswith("server/prisma/"):
            require(PRISMA_PATH.fullmatch(path), f"Unapproved Prisma path: {path}")
            committed[path] = path
        elif path.startswith("client/public/"):
            name = path.removeprefix("client/public/")
            require(re.fullmatch(r"[A-Za-z0-9_-]+\.(?:png|svg|ico|webmanifest)", name),
                    f"Unapproved client public path: {path}")
            committed["client-dist/" + name] = path
        elif path.startswith("server/src/") and path.endswith(".ts") and not path.endswith(".d.ts"):
            emitted.add("server/dist/" + path.removeprefix("server/src/").removesuffix(".ts") + ".js")
    require(all(target_paths[path] == b"100644" for path in committed.values()),
            "Committed payload inputs must be regular files")
    version = json.loads(blob(target, "package.json"))["version"]
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", version), "Invalid application version")
    metadata = {
        "format": 1, "target": target, "version": version, "platform": "linux/amd64",
        "baseline": {"revision": base, "imageId": image, "runtimeInputsSha256": sha256(json_bytes(after))},
    }
    return metadata, committed, emitted


def application_files(target, committed):
    files = {name: blob(target, path) for name, path in committed.items()}
    files["Dockerfile"] = DOCKERFILE
    return files


def is_test(name):
    return name == "server/dist/test-auth.js" or name.endswith((".test.js", ".node-test.js", ".spec.js"))


def output_files(root, prefix):
    require(root.is_dir() and not root.is_symlink(), f"Missing build output directory: {root}")
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), f"Symlink in build output: {path}")
        if not path.is_dir():
            require(path.is_file() and path.stat().st_size <= MAX_TAR, f"Invalid build output: {path}")
            yield prefix + "/" + path.relative_to(root).as_posix(), path


def validate_payload(files, committed_files, emitted):
    for name, content in committed_files.items():
        require(files.get(name) == content, f"Missing or changed committed payload: {name}")
    server_files = emitted - {name for name in emitted if is_test(name)}
    require({"server/dist/index.js", "server/dist/agent/app-knowledge.js"} <= server_files,
            "Missing server entrypoint or application manual")
    client_files = {"client-dist/index.html", "client-dist/offline-worker.js"}
    required = committed_files.keys() | server_files | client_files
    require(required <= files.keys(), "Missing payload paths: " + ", ".join(sorted(required - files.keys())))
    for name in files.keys() - required:
        require(CLIENT_ASSET.fullmatch(name) or PDF_ASSET.fullmatch(name), f"Unapproved payload path: {name}")
    assets = set(re.findall(rb'(?:src|href)="(/assets/[A-Za-z0-9_.-]+)"', files["client-dist/index.html"]))
    require(any(path.endswith(b".js") for path in assets) and any(path.endswith(b".css") for path in assets)
            and all("client-dist" + path.decode() in files for path in assets),
            "Client index must reference packaged JS and CSS")
    offline = re.search(rb"(?m)^const ASSETS = (\[[^\n]+\]);$", files["client-dist/offline-worker.js"])
    shell_assets = {
        name.removeprefix("client-dist") for name in files
        if name.startswith("client-dist/assets/") and name.endswith((".js", ".css", ".woff", ".woff2", ".svg", ".png"))
    }
    require(offline and {path for path in json.loads(offline.group(1)) if path.startswith("/assets/")} == shell_assets,
            "Client assets do not match the built offline shell")


def canonical_tar(files):
    require(sum(map(len, files.values())) < MAX_TAR, "Application exceeds the expanded size limit")
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, content in sorted(files.items()):
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            entry.mode = 0o644
            archive.addfile(entry, io.BytesIO(content))
    require(stream.tell() <= MAX_TAR, "Application exceeds the expanded size limit")
    return stream.getvalue()


def pack(destination, metadata, committed, emitted):
    require(git("rev-parse", "HEAD").decode().strip() == metadata["target"], "Build checkout is not the target SHA")
    require(not git("status", "--porcelain", "--untracked-files=no"), "Build checkout has modified tracked files")
    files = application_files(metadata["target"], committed)
    expected = files.copy()
    outputs = dict(output_files(Path("server/dist"), "server/dist"))
    require(outputs.keys() == emitted, "Server output does not match the committed TypeScript inputs")
    for name, path in outputs.items():
        if not is_test(name):
            files[name] = path.read_bytes()
    for name, path in output_files(Path("client/dist"), "client-dist"):
        files[name] = path.read_bytes()

    validate_payload(files, expected, emitted)
    files[MANIFEST] = json_bytes({**metadata, "files": {name: sha256(data) for name, data in files.items()}})
    compressed = gzip.compress(canonical_tar(files), compresslevel=6, mtime=0)
    require(len(compressed) <= MAX_ARCHIVE, "Application exceeds the compressed size limit")
    with destination.open("xb") as artifact:
        artifact.write(compressed)
    print(sha256(compressed))


def verify(source, digest, metadata, committed, emitted):
    require(re.fullmatch(r"[0-9a-f]{64}", digest), "Expected the archive SHA-256 from a trusted build record")
    with source.open("rb") as artifact:
        compressed = artifact.read(MAX_ARCHIVE + 1)
    require(len(compressed) <= MAX_ARCHIVE and sha256(compressed) == digest, "Archive size or SHA-256 mismatch")
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as archive:
        raw = archive.read(MAX_TAR + 1)
    require(len(raw) <= MAX_TAR, "Application exceeds the expanded size limit")

    files = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for entry in archive:
            require(entry.type == tarfile.REGTYPE and entry.name not in files, "Nonregular or duplicate tar entry")
            files[entry.name] = archive.extractfile(entry).read()

    # This also rejects hidden extra headers/data, noncanonical names and PAX
    # overrides before a VPS tar implementation sees the verified bytes.
    require(raw == canonical_tar(files), "Noncanonical application tar")
    require(MANIFEST in files, "Missing release manifest")
    manifest = files.pop(MANIFEST)
    require(manifest == json_bytes({**metadata, "files": {name: sha256(data) for name, data in files.items()}}),
            "Manifest target, baseline, compatibility or file integrity mismatch")
    validate_payload(files, application_files(metadata["target"], committed), emitted)
    print(json.dumps(metadata, sort_keys=True))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("check", "pack", "verify"):
        arguments = commands.add_parser(command)
        arguments.add_argument("--target", required=True)
        arguments.add_argument("--base", required=True)
        arguments.add_argument("--base-image", required=True)
        arguments.add_argument("--dep-proof", type=Path)
        if command != "check":
            arguments.add_argument("archive", type=Path)
        if command == "verify":
            arguments.add_argument("--sha256", required=True)
    args = parser.parse_args()
    try:
        manifest = release(args.target, args.base, args.base_image, args.dep_proof)
        if args.command == "pack":
            pack(args.archive, *manifest)
        elif args.command == "verify":
            verify(args.archive, args.sha256, *manifest)
        else:
            print(json.dumps(manifest[0], sort_keys=True))
    except (ValueError, OSError, EOFError, KeyError, TypeError, tarfile.TarError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Server artifact rejected: {error}\n")


if __name__ == "__main__":
    main()
