/** 同一套规则用于浏览、预检与导出。临时标识不跨插件会话复用。 */
export function resolveDocument(client, fileKey, sessionId) {
  if (client.fileKey && client.fileKey !== fileKey) {
    throw new Error("Figma file changed. Refresh the screen list.");
  }
  if (/^f2u-[a-f0-9]{32}$/.test(fileKey)) return { documentId:fileKey, identity:"plugin" };
  if (fileKey && fileKey !== "figma-local-file" && !/^f2u-[a-f0-9]{32}$/.test(fileKey)) {
    return { documentId: fileKey, identity: "fileKey" };
  }
  if (!sessionId || !sessionId.startsWith("session-")) throw new Error("Missing session document identity.");
  return {documentId:sessionId,identity:"session"};
}
