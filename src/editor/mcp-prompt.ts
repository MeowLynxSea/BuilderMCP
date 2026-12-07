/**
 * 让 AI 助手自己配置 MCP 的提示词。
 *
 * 地址取自本机正在监听的 MCP 服务；服务没起来时先给出默认地址占位。
 */

/** 本机 MCP 服务的默认地址，与 src-tauri/src/mcp.rs 里的默认端口一致。 */
export const DEFAULT_MCP_ADDRESS = 'http://127.0.0.1:38741/mcp';

/** 交给助手的提示词：说清传输方式、地址和配置写法。 */
export function mcpPrompt(url: string): string {
  const address = url || DEFAULT_MCP_ADDRESS;
  return [
    '请接入本机的「方块工坊」MCP',
    '',
    '- 传输方式：Streamable HTTP',
    `- 服务地址：${address}`,
    '',
    '如果使用 JSON 配置，请写入：',
    '```json',
    '{',
    '  "mcpServers": {',
    '    "buildermcp": {',
    '      "type": "http",',
    `      "url": "${address}"`,
    '    }',
    '  }',
    '}',
    '```',
    '',
    '这是面向 Minecraft 的三维建筑编辑器。',
  ].join('\n');
}
