import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const SYSTEM_PATH = /^\/(?:etc|bin|sbin|boot|usr|lib(?:32|64|x32)?|dev|proc|sys|run|var|root|opt)(?:\/|$)/i;
const DISK_DEVICE_PATH = /^\/dev\/(?:sd[^/]*|nvme[^/]*|vd[^/]*|xvd[^/]*)(?:\/|$)/i;
const SHELL_STARTUP_FILES = new Set([
  ".bashrc", ".bash_profile", ".bash_login", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin",
]);
const CREDENTIAL_FILES = new Set([
  "auth.json", ".netrc", ".npmrc", ".git-credentials", ".pypirc", ".htpasswd", ".pgpass", ".my.cnf",
  ".terraformrc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
]);
// Shell and REPL histories (.bash_history, .python_history, ...) often hold pasted secrets.
const HISTORY_FILE = /^\.[\w.-]*_history$/;
const CREDENTIAL_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const CONFIG_CREDENTIAL_DIRECTORIES = ["gh", "gcloud", "hub"];
// Credential locations below home that are nested inside an ordinary directory.
const NESTED_HOME_CREDENTIALS = [".docker/config.json", ...CONFIG_CREDENTIAL_DIRECTORIES.map((name) => `.config/${name}`)];

/** Match Pi's built-in file tool path normalization, apart from filesystem lookup. */
export function resolveToolPath(input: string, cwd: string, homeDir: string): string {
  let path = input.replace(UNICODE_SPACES, " ").replace(/^@/, "");
  if (sep === "\\") {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i, (_, drive: string, suffix?: string) =>
      `${drive}:\\${suffix ?? ""}`,
    );
  }
  if (path === "~" || path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) {
    path = join(homeDir, path.slice(path === "~" ? 1 : 2));
  } else if (path.startsWith("file://")) {
    path = fileURLToPath(path);
  }
  return resolve(cwd, path);
}

export function isInsideCwd(path: string, cwd: string): boolean {
  const rel = relative(cwd, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isSystemPath(path: string): boolean {
  return SYSTEM_PATH.test(path.replaceAll(sep, "/")) || /^[a-z]:[\\/](?:windows|program files(?: \(x86\))?)(?:[\\/]|$)/i.test(path);
}

export function isHomeOrRootPath(path: string, homeDir: string): boolean {
  const normalizedPath = path.toLowerCase();
  return path === parse(path).root || normalizedPath === resolve(homeDir).toLowerCase();
}

function pathParts(path: string): string[] {
  return path.toLowerCase().split(sep);
}

function isCredentialPath(parts: string[]): boolean {
  const name = parts.at(-1) ?? "";
  return CREDENTIAL_FILES.has(name) || HISTORY_FILE.test(name) || /\.(?:pem|key)$/.test(name)
    || parts.some((part, index) => CREDENTIAL_DIRECTORIES.has(part)
      || (part === ".docker" && parts[index + 1] === "config.json")
      || (part === ".config" && CONFIG_CREDENTIAL_DIRECTORIES.includes(parts[index + 1])));
}

export function isDiskDevicePath(path: string): boolean {
  return DISK_DEVICE_PATH.test(path.replaceAll(sep, "/"));
}

export function isHardBlockedWritePath(path: string): boolean {
  const parts = pathParts(path);
  return SHELL_STARTUP_FILES.has(parts.at(-1) ?? "") || isCredentialPath(parts) || isDiskDevicePath(path)
    || /^\/etc(?:\/|$)/i.test(path.replaceAll(sep, "/"));
}

export function isSecretPath(path: string): boolean {
  const parts = pathParts(path);
  // Shell startup files are secrets for reads as well as writes, so `cat
  // ~/.bashrc` goes to review instead of being deterministically allowed.
  return isCredentialPath(parts) || SHELL_STARTUP_FILES.has(parts.at(-1) ?? "")
    || parts.some((part) => part.startsWith(".env"))
    || /^\/etc\/(?:shadow|gshadow)(?:[-.]|$)/i.test(path.replaceAll(sep, "/"));
}

/**
 * True when a recursive read of `path` would reach secrets: the path is secret
 * itself, or it is the home directory, `/etc`, or an ancestor of them, or of a
 * credential location nested under home (such as `~/.config`).
 */
export function containsSecretLocation(path: string, homeDir: string): boolean {
  const home = resolve(homeDir);
  const locations = [home, ...NESTED_HOME_CREDENTIALS.map((location) => join(home, location)), "/etc/shadow"];
  return isSecretPath(path) || locations.some((location) => isInsideCwd(location, path));
}

export function isProtectedPath(path: string): boolean {
  const parts = pathParts(path);
  return isSecretPath(path) || parts.includes(".git") || parts.includes(".pi")
    || parts.some((part, index) => part === ".claude" && parts[index + 1]?.startsWith("settings"));
}
