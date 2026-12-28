/**
 * Keeps links in names and paths from working once a message is shown as a notification.
 * VS Code turns `[text](command:...)` in a notification into a link that runs the command
 * when clicked, and a folder can be given exactly that name. The invisible word joiner
 * splits the `](` a link needs. Pass the whole message through, after the names are in it.
 */
export function withoutLinks(message: string): string {
  return message.replaceAll('](', ']\u2060(');
}
