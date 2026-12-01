import { basename, dirname, resolve } from "node:path";
import {
  containsSecretLocation, isDiskDevicePath, isHardBlockedWritePath, isHomeOrRootPath, isInsideCwd, isProtectedPath, isSecretPath,
  isSystemPath,
} from "./paths.ts";

export type RuleDecision = { decision: "allow" | "block" | "review"; reason: string };
type Shell = "bash" | "powershell";
type Token = { kind: "word" | "redirect"; value: string; expands: boolean };
interface Segment {
  text: string;
  tokens: Token[];
  separator: string;
}

// Only simple command lists are eligible for deterministic approval. Keep the
// original segment text for callers and the decoded words for operand checks.
function lex(command: string, shell: Shell): { segments: Segment[]; complex: boolean } {
  const segments: Segment[] = [];
  let tokens: Token[] = [];
  let start = 0;
  let quote: "'" | '"' | undefined;
  let word = "";
  let inWord = false;
  let wordStart = 0;
  let expands = false;
  let leadingTilde = false;
  let complex = false;

  function pushWord() {
    if (!inWord) return;
    const dynamicTilde = leadingTilde && word !== "~" && !word.startsWith("~/");
    tokens.push({ kind: "word", value: word, expands: expands || dynamicTilde });
    word = "";
    inWord = false;
    expands = false;
    leadingTilde = false;
  }

  function pushSegment(end: number, separator: string) {
    pushWord();
    const text = command.slice(start, end).trim();
    if (text) segments.push({ text, tokens, separator });
    tokens = [];
    start = end + separator.length;
  }

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    if (!inWord) wordStart = index;
    if (char === (shell === "powershell" ? "`" : "\\") && quote !== "'") {
      if (next === undefined) {
        complex = true;
      } else if (shell === "powershell" || quote !== '"' || /["\\$`\n]/.test(next)) {
        if (next !== "\n") {
          word += next;
          inWord = true;
        }
        // PowerShell translates some backtick escapes into control characters.
        complex ||= shell === "powershell";
        index++;
        continue;
      }
    }
    if (char === quote) {
      if (shell === "powershell" && next === quote) {
        word += char;
        index++;
      } else {
        quote = undefined;
      }
    } else if (quote) {
      word += char;
      expands ||= quote === '"' && (char === "$" || char === "`");
      complex ||= quote === '"' && (char === "`" || (char === "$" && next === "("));
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "#" && !inWord) {
      const end = command.indexOf("\n", index);
      pushSegment(index, end === -1 ? "" : "\n");
      if (end === -1) return { segments, complex };
      start = end + 1;
      index = end;
    } else if (char === ";" || char === "\n" || char === "|" || (char === "&" && next === "&")) {
      const separator = char === next && (char === "|" || char === "&") ? char + next : char;
      pushSegment(index, separator);
      index += separator.length - 1;
    } else if (char === ">" || char === "<") {
      // Only an unquoted number adjacent to the operator denotes an fd.
      if (inWord && /^\d+$/.test(command.slice(wordStart, index))) {
        word = "";
        inWord = false;
      }
      pushWord();
      if (shell === "bash" && char === ">" && next === "&" && /^\d+$/.test(command.slice(wordStart, index))) {
        const duplicate = /^>&\d+(?=$|[ \t\n;|&<>])/.exec(command.slice(index));
        if (duplicate) {
          index += duplicate[0].length - 1;
          continue;
        }
      }
      const operator = char === next ? char + next : char;
      tokens.push({ kind: "redirect", value: operator, expands: false });
      complex ||= char === "<" || next === "|" || next === "(";
      index += operator.length - 1;
    } else if (char === " " || char === "\t" || (shell === "powershell" && /\s/.test(char))) {
      pushWord();
    } else {
      // Bash also expands a tilde after `=` in an assignment-like word
      // (`echo a=~/x` prints a home path), even though the word does not start
      // with the tilde. Treat that as expansion so it goes to review.
      const assignmentTilde = char === "~" && word.endsWith("=");
      if (!inWord && char === "~") leadingTilde = true;
      word += char;
      inWord = true;
      expands ||= assignmentTilde || /[$`*?[]/.test(char);
      complex ||= /[`(){}&]/.test(char) || (shell === "powershell" && /[@,]/.test(char));
    }
  }
  pushSegment(command.length, "");
  return { segments, complex: complex || quote !== undefined };
}

export function splitShellCommand(command: string, shell: Shell = "bash"): string[] {
  return lex(command, shell).segments.map((segment) => segment.text);
}

const READ_COMMANDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "grep", "rg", "echo", "printf", "which", "file", "stat",
  "du", "df", "tree", "sort", "uniq", "diff", "cut",
]);
const GIT_READ_COMMANDS = new Set(["status", "diff", "log", "show", "branch", "rev-parse", "blame", "ls-files"]);
const ELEVATION_COMMANDS = new Set(["sudo", "su", "doas"]);
const POWER_COMMANDS = new Set(["shutdown", "reboot", "halt", "poweroff"]);
const DOWNLOAD_COMMANDS = new Set(["curl", "wget", "invoke-webrequest", "iwr"]);
const INTERPRETERS = /^(?:sh|bash|dash|zsh|ksh|fish|pwsh|powershell|python(?:\d+(?:\.\d+)?)?)$/;

function executable(word: string): string {
  return (word.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
}

function commandWords(tokens: Token[]): { words: Token[]; outputs: Token[] } {
  const words: Token[] = [];
  const outputs: Token[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "word") {
      words.push(token);
    } else if (tokens[index + 1]?.kind === "word") {
      if (token.value.startsWith(">")) outputs.push(tokens[index + 1]);
      index++;
    }
  }
  return { words, outputs };
}

function isNullRedirect(value: string): boolean {
  return value === "/dev/null" || value.startsWith("/dev/null/");
}

function isStaticWord({ value, expands }: Token): boolean {
  return !expands && !/[*?[\]]/.test(value);
}

// Arguments that keep read commands non-destructive are listed explicitly:
// a flag this code has not vetted (such as sort's -o or --compress-program)
// goes to review.
const READ_OPTION_FLAGS: Record<string, string[]> = {
  cat: ["A", "b", "e", "E", "n", "s", "t", "T", "u", "v"],
  head: ["c", "n", "q", "v", "z"],
  tail: ["c", "f", "F", "n", "q", "v", "z"],
  wc: ["c", "l", "L", "m", "w"],
  grep: ["A", "B", "C", "E", "F", "H", "I", "L", "P", "R", "T", "Z", "a", "b", "c", "e", "f", "h",
    "i", "l", "m", "n", "o", "p", "q", "r", "s", "v", "w", "x", "z"],
  // ripgrep can run a program named by --pre or --hostname-bin, or spawn PATH
  // decompressors via -z/--search-zip, so its whole option surface is an
  // allowlist rather than a denylist. -L/--follow is omitted because path
  // checks are lexical and must not be led through a symlink.
  rg: ["0", "a", "A", "b", "B", "c", "C", "d", "e", "E", "f", "F", "g", "H", "h", "i", "I",
    "j", "l", "m", "M", "n", "N", "o", "P", "p", "q", "r", "s", "S", "t", "T", "U", "u", "v",
    "V", "w", "x"],
  sort: ["b", "c", "d", "f", "g", "h", "i", "k", "M", "n", "R", "r", "s", "t", "u", "V", "z"],
  uniq: ["c", "d", "D", "f", "i", "s", "u", "w", "z"],
  diff: ["a", "B", "b", "c", "C", "d", "D", "e", "E", "f", "H", "i", "I", "l", "L", "n", "N", "p",
    "q", "r", "s", "S", "t", "T", "u", "U", "v", "w", "W", "x", "y", "Z"],
  cut: ["b", "c", "d", "f", "n", "s", "z"],
  tree: ["a", "C", "d", "f", "F", "g", "h", "i", "L", "l", "n", "p", "q", "s", "t", "u", "v"],
  // `file -z`, `-Z`, and `--uncompress` run PATH-resolved decompressors, so
  // those flags are omitted and go to review.
  file: ["b", "d", "e", "E", "f", "F", "h", "i", "k", "L", "l", "m", "n", "N", "P", "p",
    "r", "s", "S", "v"],
};

const READ_LONG_OPTIONS: Record<string, string[]> = {
  cat: ["--number", "--number-nonblank", "--show-all", "--show-ends", "--show-tabs", "--show-nonprinting", "--squeeze-blank"],
  head: ["--bytes", "--lines", "--quiet", "--silent", "--verbose", "--zero-terminated"],
  tail: ["--bytes", "--follow", "--lines", "--quiet", "--retry", "--silent", "--verbose", "--zero-terminated"],
  wc: ["--bytes", "--chars", "--lines", "--max-line-length", "--words"],
  grep: ["--after-context", "--basic-regexp", "--before-context", "--binary", "--byte-offset",
    "--color", "--colour", "--context", "--count", "--directories", "--extended-regexp", "--exclude",
    "--exclude-dir", "--exclude-from", "--file", "--files-with-matches", "--files-without-match",
    "--fixed-strings", "--heading", "--help", "--ignore-case", "--include", "--invert-match",
    "--label", "--line-buffered", "--line-number", "--line-regexp", "--max-count", "--no-filename",
    "--no-group-separator", "--no-messages", "--null", "--null-data", "--only-matching",
    "--perl-regexp", "--quiet", "--recursive", "--regexp", "--silent", "--text", "--threads",
    "--version", "--with-filename", "--word-regexp", "--dereference-recursive"],
  // Program-executing options (--pre, --pre-glob, --hostname-bin, --search-zip)
  // and anything else not vetted here go to review.
  rg: ["--after-context", "--before-context", "--byte-offset", "--case-sensitive", "--color",
    "--colors", "--column", "--context", "--context-separator", "--count", "--count-matches",
    "--crlf", "--encoding", "--file", "--files", "--files-with-matches", "--files-without-match",
    "--fixed-strings", "--glob", "--glob-case-insensitive", "--heading", "--help", "--hidden",
    "--iglob", "--ignore-case", "--ignore-file", "--ignore-file-case-insensitive", "--include-zero",
    "--json", "--line-number", "--line-regexp", "--max-columns", "--max-columns-preview",
    "--max-count", "--max-depth", "--max-filesize", "--multiline", "--multiline-dotall",
    "--no-config", "--no-filename", "--no-heading", "--no-ignore", "--no-ignore-dot",
    "--no-ignore-exclude", "--no-ignore-files", "--no-ignore-global", "--no-ignore-messages",
    "--no-ignore-parent", "--no-ignore-vcs", "--no-line-number", "--no-messages",
    "--no-require-git", "--no-unicode", "--null", "--null-data", "--only-matching", "--passthru",
    "--path-separator", "--pcre2", "--pretty", "--quiet", "--regex-size-limit", "--regexp",
    "--replace", "--smart-case", "--sort", "--sortr", "--stats",
    "--stop-on-nonmatch", "--text", "--threads", "--type", "--type-add", "--type-clear",
    "--type-list", "--type-not", "--unrestricted", "--version", "--vimgrep", "--with-filename",
    "--word-regexp"],
  sort: ["--buffer-size", "--check", "--dictionary-order", "--field-separator", "--general-numeric-sort",
    "--help", "--human-numeric-sort", "--ignore-case", "--ignore-leading-blanks", "--ignore-nonprinting",
    "--key", "--merge", "--month-sort", "--numeric-sort", "--random-sort", "--random-source",
    "--reverse", "--sort", "--stable", "--temporary-directory", "--unique", "--version", "--zero-terminated"],
  uniq: ["--all-repeated", "--check-chars", "--count", "--ignore-case", "--repeated", "--skip-chars",
    "--skip-fields", "--unique", "--zero-terminated"],
  diff: ["--binary", "--brief", "--color", "--context", "--exclude", "--expand-tabs", "--from-file",
    "--help", "--horizon-lines", "--ignore-all-space", "--ignore-blank-lines", "--ignore-case",
    "--ignore-file-name-case", "--ignore-matching-lines", "--ignore-space-change",
    "--ignore-tab-expansion", "--ignore-trailing-space", "--initial-tab", "--label", "--left-column",
    "--minimal", "--new-file", "--no-dereference", "--no-ignore-file-name-case", "--normal",
    "--paginate", "--recursive", "--report-identical-files", "--show-c-function",
    "--show-function-line", "--side-by-side", "--speed-large-files", "--strip-trailing-cr",
    "--suppress-blank-empty", "--suppress-common-lines", "--tabsize", "--text", "--to-file",
    "--unidirectional-new-file", "--unified", "--version", "--width"],
  cut: ["--bytes", "--characters", "--complement", "--delimiter", "--fields", "--help",
    "--only-delimited", "--output-delimiter", "--zero-terminated"],
  tree: ["--charset", "--dirsfirst", "--filelimit", "--help", "--ignore-case", "--inodes", "--level",
    "--matchdirs", "--noreport", "--prune", "--sort", "--timefmt", "--version"],
  file: ["--brief", "--dereference", "--exclude", "--extension", "--help", "--keep-going", "--list",
    "--magic-file", "--mime", "--mime-encoding", "--mime-type", "--no-buffer", "--no-dereference",
    "--no-pad", "--preserve-date", "--separator", "--version", "--version-quiet"],
};

// Short options that take a value, as the real tools define them (GNU
// coreutils, grep, diffutils, file, ripgrep). With getopt parsing, the rest of
// the cluster is that value. A value letter only tells the option-value check
// where the value starts; it does not make an option known, so sort's `-o`,
// `-S`, and `-T` stay unknown. tree is not getopt-based: `-L` reads the next
// argument and later letters in its cluster are still options, so tree has no
// entry and its long options are covered by the `--opt=value` rule.
const READ_OPTION_VALUES: Record<string, string> = {
  head: "cn", tail: "cn", grep: "ABCDdefm", sort: "koStT", cut: "bcdf", uniq: "fsw", diff: "CDFISUWxX",
  file: "efFmP", ls: "ITw", du: "X", rg: "ABCEdefgjmrTtM",
};

// Git's short options depend on the subcommand. Attached values (`-S.env`) are
// covered by the cluster rule for any listed letter; the letters that take a
// standalone value are also taken from the next argument.
const GIT_OPTION_VALUE_LETTERS: Record<string, string> = {
  blame: "SL",
  "ls-files": "xX",
  diff: "DFGIOSWXU",
  log: "DGLOSWU",
  show: "DGLOSWU",
};

// A digit in a read command's cluster is a count (`head -5`, `grep -3`).
const DIGITS = "0123456789";

type ClusterParse = "unknown" | "complete" | "needs-value";

// Walks a short-option cluster such as `-xvk`: every letter must be listed in
// `flags`. A letter in `values` ends the cluster, and its value is either the
// rest of the token or, when nothing follows, the next argument.
function parseShortCluster(option: string, flags: string, values: string): ClusterParse {
  for (let index = 1; index < option.length; index++) {
    const letter = option[index];
    if (!flags.includes(letter)) return "unknown";
    if (values.includes(letter)) return index === option.length - 1 ? "needs-value" : "complete";
  }
  return "complete";
}

function isKnownOption(name: string, option: string): boolean {
  if (option.startsWith("--")) {
    const long = option.split("=")[0];
    return (READ_LONG_OPTIONS[name] ?? []).includes(long);
  }
  const flags = (READ_OPTION_FLAGS[name] ?? []).join("") + DIGITS;
  return parseShortCluster(option, flags, READ_OPTION_VALUES[name] ?? "") !== "unknown";
}

function nonOptionArgs(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith("-") || arg === "-");
}

// The values reachable through a command's short-option clusters: the rest of
// the token after a value-taking letter, or the next argument when that letter
// ends the token.
function shortOptionValues(args: string[], valueLetters: string): string[] {
  const values: string[] = [];
  if (valueLetters === "") return values;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("-") || arg === "-" || arg.startsWith("--")) continue;
    for (let position = 1; position < arg.length; position++) {
      if (!valueLetters.includes(arg[position])) continue;
      const attached = arg.slice(position + 1);
      if (attached !== "") values.push(attached);
      else if (args[index + 1] !== undefined) values.push(args[index + 1]);
      break;
    }
  }
  return values;
}

// Development commands declare their value options explicitly, so their space
// form (`pytest --tb short`, `npx tsc -p tsconfig.json`) is known too.
function devOptionValueCandidates(name: string, args: string[]): string[] {
  const spec = name === "npx" ? DEV_OPTIONS[args[0]] : DEV_OPTIONS[name];
  if (spec === undefined) return [];
  const optionArgs = name === "npx" || name === "go" || name === "cargo" ? args.slice(1) : args;
  const values = shortOptionValues(optionArgs, spec.shortValues);
  for (let index = 0; index < optionArgs.length; index++) {
    const arg = optionArgs[index];
    if (!arg.startsWith("--") || !spec.longValues.includes(arg.slice(2))) continue;
    if (optionArgs[index + 1] !== undefined) values.push(optionArgs[index + 1]);
    index++;
  }
  return values;
}

const READ_GLOB_SELECTORS: Record<string, { short: string; long: string[] }> = {
  rg: { short: "g", long: ["--glob", "--iglob"] },
  grep: { short: "", long: ["--include"] },
};

function globSelectorValues(name: string, args: string[]): string[] {
  const spec = READ_GLOB_SELECTORS[name];
  if (spec === undefined) return [];
  const values = shortOptionValues(args, spec.short);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      if (spec.long.includes(arg.slice(0, eq))) values.push(arg.slice(eq + 1));
    } else if (spec.long.includes(arg) && args[index + 1] !== undefined) {
      values.push(args[index + 1]);
      index++;
    }
  }
  return values;
}

// The strings an allowlisted command may interpret as paths from inside its
// options. Rather than naming each option, take every value the option syntax
// makes reachable: the text after the first `=` of a `--opt=value` token, the
// rest of a short cluster after a value-taking letter (or the next argument
// when that letter ends the token), Git's per-subcommand value letters, and
// the value options development commands declare. A value that is not a path
// merely adds a review, while a missed one could read a secret.
function optionValueCandidates(name: string, args: string[]): string[] {
  const values = args
    .filter((arg) => arg.startsWith("--") && arg.includes("="))
    .map((arg) => arg.slice(arg.indexOf("=") + 1));
  if (name === "git") {
    const gitArgs = gitCommandArgs(args);
    return values.concat(shortOptionValues(gitArgs.slice(1), GIT_OPTION_VALUE_LETTERS[gitArgs[0]] ?? ""));
  }
  if (name === "npx" || DEV_OPTIONS[name] !== undefined) return values.concat(devOptionValueCandidates(name, args));
  return values.concat(shortOptionValues(args, READ_OPTION_VALUES[name] ?? ""));
}

const SECRET_GLOB_PATTERN = /(?:^|[/\\*?.])(?:\.env|id_(?:rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|\.git-credentials|\.pypirc|\.htpasswd|\.pgpass|\.my\.cnf|\.terraformrc|auth\.json|\.(?:ssh|aws|gnupg|kube))(?:$|[/\\*?.])|_history(?:$|[/\\*?.])|\.(?:pem|key)(?:$|[/\\*?])|\/etc\/(?:shadow|gshadow)/i;

function globTargetsSecret(value: string): boolean {
  // Leading `!` in ripgrep globs excludes files rather than selecting them.
  if (value.startsWith("!")) return false;
  return /[*?[\]]/.test(value) && SECRET_GLOB_PATTERN.test(value);
}

// A read command's option value can be a secret file to print (`diff
// --from-file=.env`), a directory or home path to walk (`diff --files0-from=~`),
// or an output/temp destination the tool writes to (`sort -T ~/.bashrc`).
function optionValueReferencesRisk(name: string, args: string[], cwd: string, homeDir: string): boolean {
  return optionValueCandidates(name, args).some((value) => {
    const path = pathForOperand(value, cwd, homeDir);
    return isSecretPath(path) || isHardBlockedWritePath(path) || containsSecretLocation(path, homeDir);
  });
}

const ALWAYS_RECURSIVE_READS = new Set(["rg", "find", "tree", "du"]);
// GNU tools accept unambiguous abbreviations of long options; ls has no
// option list, so any `--rec…` prefix counts as `--recursive`. grep's `-d` and
// `--directories` can select `recurse`, so they count as recursive.
const RECURSIVE_OPTIONS: Record<string, RegExp> = {
  grep: /^(?:-[^-]*[rRd]|--(?:recursive|dereference-recursive|directories)(?:=|$))/,
  diff: /^(?:-[^-]*r|--recursive$)/,
  ls: /^(?:-[^-]*R|--rec)/,
};

// The paths a command reads recursively, or undefined when it reads nothing
// recursively. Option values are not parsed per tool, so every non-option
// argument counts as a root (a pattern like `.` at worst causes a review).
// The working directory always counts too: these tools read it when no path
// is given, and telling patterns and option values (`tree -L 2`) apart from
// paths would need a parser per tool. This only adds reviews when the
// session itself runs from home or above.
function recursiveReadRoots(name: string, args: string[]): string[] | undefined {
  const operands = nonOptionArgs(args);
  // `git diff` compares two filesystem paths when one lies outside the repository.
  if (name === "git") return gitCommandArgs(args)[0] === "diff" ? operands : undefined;
  // `diff` walks every directory operand even without `-r` (and with `-N` it
  // descends into one), and it never reads the working directory by default,
  // so only the operands count.
  if (name === "diff") return operands;
  const recursive = ALWAYS_RECURSIVE_READS.has(name) || args.some((arg) => RECURSIVE_OPTIONS[name]?.test(arg));
  return recursive ? [".", ...operands] : undefined;
}

function readsBroadRoot(name: string, args: string[], cwd: string, homeDir: string): boolean {
  const roots = recursiveReadRoots(name, args) ?? [];
  return roots.some((root) => containsSecretLocation(pathForOperand(root, cwd, homeDir), homeDir));
}

function commandStart(words: Token[]): number {
  // Recognize direct invocation after shell assignments and common wrappers.
  // Wrappers are inspected for blocks, but are not part of the allowlist.
  return words.findIndex(({ value }) => !/^[A-Za-z_]\w*=/.test(value)
    && !["command", "exec", "env", "nohup", "&"].includes(executable(value)));
}

function pathForOperand(operand: string, cwd: string, homeDir: string): string {
  return resolve(cwd, operand.replace(/^(?:~|\$(?:HOME|\{HOME\}|env:USERPROFILE))(?=\/|\\|$)/i, homeDir));
}

function isDangerousRmTarget(operand: string, cwd: string, homeDir: string): boolean {
  const path = pathForOperand(operand, cwd, homeDir);
  return /^\.\.(?:\/|$)/.test(operand) || /^(?:\.\/|\/)?\*+\/?$/.test(operand)
    || /^~(?:\/\*+)?$/.test(operand) || isHomeOrRootPath(path, homeDir) || isSystemPath(path);
}

// `-d`, `-F`, and `-T` take a value and can read a local file (`@file`).
// The letters are matched anywhere in a short-option cluster; curl rejects
// unknown mixed-case options, while `-D` and `-f` are harmless.
function curlReferencesFile(args: string[]): boolean {
  let valueFollows = false;
  let uploadValueFollows = false;
  for (const arg of args) {
    if (/^--(?:data(?:-binary|-urlencode|-ascii)?|form|upload-file)(?:=(.*))?$/.test(arg)) return true;
    if (uploadValueFollows) return true;
    if (valueFollows) {
      if (/(?:^|=)@|=</.test(arg)) return true;
      valueFollows = false;
      continue;
    }
    if (!arg.startsWith("-") || arg.startsWith("--")) continue;
    const cluster = arg.slice(1);
    for (let index = 0; index < cluster.length; index++) {
      const flag = cluster[index];
      if (flag !== "d" && flag !== "F" && flag !== "T") continue;
      const value = cluster.slice(index + 1);
      if (flag === "T") {
        if (value !== "") return true;
        uploadValueFollows = true;
      } else if (value !== "") {
        if (/^(?:@|=@|=<|<)/.test(value)) return true;
      } else {
        valueFollows = true;
      }
      break;
    }
  }
  return false;
}

function gitCommandArgs(args: string[]): string[] {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(args[index])) index++;
    index++;
  }
  return args.slice(index);
}

function hardBlock(name: string, args: string[], cwd: string, homeDir: string): string | undefined {
  const [subcommand] = args;
  if (ELEVATION_COMMANDS.has(name)) return "Privilege escalation is blocked";
  if (POWER_COMMANDS.has(name)) return "Shutting down or restarting the system is blocked";
  if (name === "rm" || name === "remove-item") {
    const optionEnd = args.indexOf("--");
    const options = optionEnd === -1 ? args : args.slice(0, optionEnd);
    const operands = optionEnd === -1 ? args.filter((arg) => !arg.startsWith("-")) : args.slice(optionEnd + 1);
    if (options.some((arg) => /^(?:--?(?:recursive|recurse|force)|-[^-]*[rRf][^-]*)$/.test(arg))
      && operands.some((arg) => isDangerousRmTarget(arg, cwd, homeDir))) {
      return "Forced or recursive deletion of a broad or system path is blocked";
    }
  }
  const fileDestinations = ["cp", "mv", "install", "ln", "tee", "touch", "truncate", "set-content", "add-content", "out-file"];
  if (/^mkfs(?:\.|$)/.test(name) || (name === "dd" && args.some((arg) => /^of=\/dev\//.test(arg)))
    || (fileDestinations.includes(name) && args.some((arg) => isDiskDevicePath(pathForOperand(arg, cwd, homeDir))))) {
    return "Formatting or writing directly to a device is blocked";
  }
  if (name === "chmod" && args.includes("777") && (args.some((arg) => /^-[^-]*R|^--recursive$/.test(arg))
    || args.some((arg) => arg !== "777" && /^\/+$/u.test(arg)))) {
    return "Setting world-writable permissions recursively or at the filesystem root is blocked";
  }
  const gitArgs = name === "git" ? gitCommandArgs(args) : [];
  if (gitArgs[0] === "push") {
    const rest = gitArgs.slice(1);
    if (rest.some((arg) => /^(?:-[^-]*f[^-]*|--force(?:-with-lease(?:=.*)?|-if-includes)?|--mirror)$/.test(arg))) {
      return "Force-pushing or mirroring Git refs is blocked";
    }
    if (rest.some((arg) => /(?:^|:)\+?(?:refs\/heads\/)?(?:main|master)$/.test(arg))) {
      return "Pushing to main or master is blocked";
    }
  }
  if (gitArgs[0] === "config" && gitArgs.includes("--global")) return "Global Git configuration changes are blocked";
  if ((name === "curl" && curlReferencesFile(args))
    || (["scp", "rsync"].includes(name) && args.some((arg) => /^(?:(?:[^\s@]+@)?(?:[\w.-]+|\[[\da-f:]+\]):|(?:rsync|scp|ssh):\/\/)/i.test(arg)
      && !(process.platform === "win32" && /^[a-z]:[\\/]/i.test(arg))))
    || ["nc", "netcat", "ncat"].includes(name)) {
    return "Commands that can transfer local data to a remote host are blocked";
  }
  if (name === "crontab" || (name === "systemctl" && args.some((arg) => ["enable", "disable", "stop"].includes(arg)))) {
    return "Changing scheduled jobs or system services is blocked";
  }
  if (["iptables", "ufw"].includes(name) && args.includes("disable")) return "Disabling firewall protection is blocked";
  if ((["npm", "cargo"].includes(name) && subcommand === "publish") || (name === "docker" && subcommand === "push")) {
    return "Publishing packages or container images is blocked";
  }
  if ((name === "kubectl" && args.some((arg) => arg === "delete" || arg === "apply"))
    || (name === "terraform" && args.some((arg) => arg === "apply" || arg === "destroy"))) {
    return "Applying or destroying infrastructure changes is blocked";
  }
  return undefined;
}

function isAllowedOption(name: string, arg: string): boolean {
  // Commands without a list have no options that write files.
  if (READ_OPTION_FLAGS[name] === undefined) return !(name === "printf" && /^-v/.test(arg));
  if (!arg.startsWith("-") || arg === "-") return true;
  return arg.startsWith("--")
    ? (READ_LONG_OPTIONS[name] ?? []).some((option) => arg === option || arg.startsWith(`${option}=`))
    : isKnownOption(name, arg);
}

// The options a development command may use. Every option token must match an
// entry as a whole; anything else goes to review.
interface DevOptionSpec {
  /** Single-letter flags, such as pytest's `-q`. */
  shortFlags: string;
  /** Single-letter options that take a value, such as tsc's `-p FILE`. */
  shortValues: string;
  /** Whether short options can be combined into clusters such as `-xvk EXPR`. */
  clusters: boolean;
  /** Whether `-name` is a long option, as with Go's flag package. */
  singleDashLong: boolean;
  longFlags: string[];
  /** Long options that take a value as `--name=value` or `--name value`. */
  longValues: string[];
}

const NO_OPTIONS: DevOptionSpec = {
  shortFlags: "", shortValues: "", clusters: false, singleDashLong: false, longFlags: [], longValues: [],
};

const DEV_OPTIONS: Record<string, DevOptionSpec> = {
  pytest: {
    ...NO_OPTIONS, shortFlags: "qvx", shortValues: "km", clusters: true,
    longFlags: ["quiet", "verbose", "exitfirst", "no-header"], longValues: ["color", "tb", "maxfail", "durations"],
  },
  go: { ...NO_OPTIONS, singleDashLong: true, longFlags: ["v", "race", "short"], longValues: ["count", "run", "timeout"] },
  cargo: {
    ...NO_OPTIONS,
    longFlags: ["release", "workspace", "all-targets", "all-features", "no-default-features", "locked", "offline", "quiet", "verbose"],
  },
  tsc: {
    ...NO_OPTIONS, shortFlags: "b", shortValues: "p",
    longFlags: ["noEmit", "incremental", "pretty", "strict"], longValues: ["project", "target", "module"],
  },
  vitest: { ...NO_OPTIONS, longFlags: ["run", "watch", "reporter", "coverage", "silent", "passWithNoTests"] },
};

function shortOptionParse(option: string, spec: DevOptionSpec): ClusterParse {
  const known = spec.shortFlags + spec.shortValues;
  if (spec.clusters) return parseShortCluster(option, known, spec.shortValues);
  if (option.length !== 2 || !known.includes(option[1])) return "unknown";
  return spec.shortValues.includes(option[1]) ? "needs-value" : "complete";
}

function longOptionParse(option: string, spec: DevOptionSpec): ClusterParse {
  const body = option.replace(/^--?/, "");
  const equals = body.indexOf("=");
  const name = equals === -1 ? body : body.slice(0, equals);
  if (spec.longValues.includes(name)) return equals === -1 ? "needs-value" : "complete";
  return equals === -1 && spec.longFlags.includes(name) ? "complete" : "unknown";
}

function allowsDevOptions(args: string[], spec: DevOptionSpec): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("-") || arg === "-") continue;
    const isLong = arg.startsWith("--") || spec.singleDashLong;
    const parse = isLong ? longOptionParse(arg, spec) : shortOptionParse(arg, spec);
    if (parse === "unknown") return false;
    if (parse === "needs-value") {
      index++;
      // Go's flag package takes the next argument as the value even when it
      // looks like an option, so `-run -exec=x` must not hide `-exec`.
      if (args[index]?.startsWith("-")) return false;
    }
  }
  return true;
}

// Package scripts for npx/go/cargo/pytest/make are safe only when every
// option is on an explicit list; unknown options can write files or run
// arbitrary programs (`pytest --basetemp`, `go test -exec`, `go build -o`).
function isAllowedDevCommand(name: string, args: string[]): boolean {
  const [first, second] = args;
  if (name === "node") return args.length === 1 && first === "--version";
  // npm forwards every trailing argument to the script, including everything
  // after `--`, so the only safe forms are exactly `npm test` and
  // `npm run <script>` with nothing else (`--outputFile=~/.bashrc` would
  // otherwise reach the underlying tool).
  if (name === "npm") {
    if (first === "test") return args.length === 1;
    return first === "run" && args.length === 2 && ["test", "lint", "build", "typecheck"].includes(second);
  }
  if (name === "npx") return (first === "tsc" || first === "vitest") && allowsDevOptions(args.slice(1), DEV_OPTIONS[first]);
  if (name === "make") return args.length === 1 && first === "test";
  if (name === "pytest") return allowsDevOptions(args, DEV_OPTIONS.pytest);
  if (name === "go") return ["test", "build", "vet"].includes(first) && allowsDevOptions(args.slice(1), DEV_OPTIONS.go);
  if (name === "cargo") return ["test", "build", "check"].includes(first) && allowsDevOptions(args.slice(1), DEV_OPTIONS.cargo);
  return false;
}

function isAllowed(name: string, args: string[]): boolean {
  const [first, second] = args;
  if (READ_COMMANDS.has(name)) {
    // rg runs the program named by --pre and --hostname-bin. Both are kept off
    // the allowlist above; this check states the rule in one place.
    if (name === "rg" && args.some((arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg))) return false;
    // POSIX uniq takes an optional OUTPUT file as its second operand.
    if (name === "uniq" && nonOptionArgs(args).length > 1) return false;
    return args.every((arg) => isAllowedOption(name, arg));
  }
  if (name === "find") return !args.some((arg) => /^-(?:exec(?:dir)?|delete|ok(?:dir)?|fprint0?|fprintf|fls)$/.test(arg));
  if (name === "git") {
    // Git permits external diff drivers, show/log/diff accept output files, and
    // `diff --no-index` compares arbitrary filesystem paths.
    if (args.some((arg) => /^--(?:ext-diff|textconv|output|no-index)(?:=|$)/.test(arg))) return false;
    if (first === "remote") return args.length === 2 && second === "-v";
    if (first === "stash") return second === "list";
    // `git branch foo` creates a branch; `-l` alone doesn't force list mode.
    if (first === "branch") {
      const flags = args.slice(1);
      const lists = flags.some((arg) => arg === "--list");
      return flags.every((arg) => /^(?:-[alrv]+|--(?:all|list|remotes|verbose|show-current))$/.test(arg)
        || (lists && !arg.startsWith("-")));
    }
    return GIT_READ_COMMANDS.has(first);
  }
  return isAllowedDevCommand(name, args);
}

export function classifyShellCommand(command: string, cwd: string, homeDir: string, shell: Shell = "bash"): RuleDecision {
  const { segments, complex } = lex(command, shell);
  let reviewReason = complex ? "Shell command contains syntax that requires review" : undefined;
  let pipelineDownloads = false;
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/.test(command)) {
    return { decision: "block", reason: "A shell fork bomb is blocked" };
  }

  for (const { tokens, separator } of segments) {
    const { words, outputs } = commandWords(tokens);
    const start = commandStart(words);
    const commandWord = words[start]?.value ?? "";
    const name = executable(commandWord);
    const argTokens = words.slice(start + 1);
    const args = argTokens.map((token) => token.value);
    const allowlisted = isAllowed(name, args);

    if (pipelineDownloads && INTERPRETERS.test(name)) {
      return { decision: "block", reason: "Piping a remote download into an interpreter is blocked" };
    }
    pipelineDownloads = separator === "|" && (pipelineDownloads || DOWNLOAD_COMMANDS.has(name));

    const blocked = hardBlock(name, args, cwd, homeDir);
    if (blocked) return { decision: "block", reason: blocked };

    for (const { value, expands } of outputs) {
      const path = pathForOperand(value, cwd, homeDir);
      if (isHardBlockedWritePath(path)) {
        return { decision: "block", reason: "Redirecting output to a device, system file, or credential file is blocked" };
      }
      const nullTarget = isNullRedirect(value);
      if (expands || /[*?[\]]/.test(value) || (!nullTarget && (!isInsideCwd(path, cwd) || isProtectedPath(path)))) {
        reviewReason ??= "Output redirection targets a protected, external, or dynamic path";
      }
    }
    if (tokens.some((token, index) => token.kind === "redirect" && tokens[index + 1]?.kind !== "word")) {
      reviewReason ??= "Shell redirection has no literal target";
    }
    if (name === "eval") reviewReason ??= "Shell eval requires review";
    if (words.some(({ expands }) => expands)) reviewReason ??= "Shell expansion requires review";
    const staticArgs = argTokens.filter(isStaticWord).map((token) => token.value);
    const literalArgs = argTokens.filter((token) => !token.expands).map((token) => token.value);
    if (staticArgs.some((arg) => isSecretPath(pathForOperand(arg, cwd, homeDir)))) {
      reviewReason ??= "Shell command references a secret path";
    }
    if (((READ_COMMANDS.has(name) || allowlisted) && optionValueReferencesRisk(name, staticArgs, cwd, homeDir))
      || globSelectorValues(name, literalArgs).some(globTargetsSecret)) {
      reviewReason ??= "Shell command option value references a secret or external path";
    }
    if (readsBroadRoot(name, args, cwd, homeDir)) {
      reviewReason ??= "Recursive read covers the home directory, the filesystem root, or a credential directory";
    }
    const bareName = shell === "bash" ? commandWord : commandWord.toLowerCase();
    if (start !== 0 || bareName !== name || !allowlisted) {
      reviewReason ??= "Shell command is not on the read-only or development allowlist";
    }
  }
  if (reviewReason || segments.length === 0) return { decision: "review", reason: reviewReason ?? "Shell command is empty" };
  return { decision: "allow", reason: "Shell command matches the read-only or development allowlist" };
}
