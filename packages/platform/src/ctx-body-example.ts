// A quoted relative file works in both PowerShell and cmd, independent of the pipe code page.
export function ctxBodyExample(platform: string = process.platform) {
  const windows = platform === 'win32' || platform === 'windows';
  const file = windows ? '--file "body.txt"' : '--file -';
  const requiredBody = windows ? file : "<<'EOF'";
  const body = windows ? file : `${file} ${requiredBody}`;
  return {
    file,
    requiredBody,
    requiredHelp: windows ? `${file} for a UTF-8 text file` : `${requiredBody} for verbatim stdin`,
    body,
    shell: windows ? 'PowerShell or cmd.exe' : 'bash',
    help: windows ? `${file} for a UTF-8 text file` : `${body} for verbatim stdin`,
    instructions: windows
      ? [
          'PowerShell may be 5.1. Avoid `&&` and `||` there. Use `A; if ($?) { B } else { exit 1 }` for success or `A; if (-not $?) { B }` for failure.',
          'Write the literal body to a new UTF-8 file without BOM in the working directory. Replace "body.txt" with its quoted path and remove it after use.',
        ]
      : [],
  };
}
