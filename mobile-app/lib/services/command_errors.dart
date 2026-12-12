/// Turns a refusal the user can fix into what to do about it; other errors pass through.
///
/// The app, relay and extension update separately. When the app is newer, the extension or relay
/// refuses commands it doesn't know yet, with messages that don't say what to do.
String friendlyCommandError(String raw) {
  if (raw.contains('not an allowed remote capability') || raw.contains('Unknown command type')) {
    return 'The Cursor Remote extension on your computer is older than this app. '
        'In Cursor, run "Developer: Reload Window" (or install the latest extension), then try again.';
  }
  if (raw == 'The relay blocked this command') {
    return 'The relay refused this command. If the app was just updated, redeploy your relay too.';
  }
  return raw;
}
