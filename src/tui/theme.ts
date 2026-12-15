import type { EditorTheme, MarkdownTheme, SelectListTheme } from '@earendil-works/pi-tui';

/** 包裹精确起止 SGR 转义序列的样式辅助函数（只重置对应属性，避免 `\x1b[0m` 冲掉外层卡片背景色）。 */
function sgr(openCode: string, closeCode: string): (text: string) => string {
  return (text: string) => `\x1b[${openCode}m${text}\x1b[${closeCode}m`;
}

/** 包裹整行背景色的辅助函数：若行内包含外部代码输出的全局重置（`\x1b[0m` / `\x1b[49m`），自动续接背景色避免色块断层。 */
function bgSgr(code: string): (text: string) => string {
  const open = `\x1b[${code}m`;
  return (text: string) =>
    `${open}${text.replace(/\x1b\[(?:0|49)m/g, (seq) => `${seq}${open}`)}\x1b[0m`;
}

/** 终端基础样式函数集合（纯 ANSI 转义，精确复位前景色与字重，兼容卡片背景色嵌套）。 */
export const styles = {
  bold: sgr('1', '22'),
  dim: sgr('2', '22'),
  italic: sgr('3', '23'),
  underline: sgr('4', '24'),
  strikethrough: sgr('9', '29'),
  cyan: sgr('36', '39'),
  boldCyan: sgr('1;36', '22;39'),
  green: sgr('32', '39'),
  boldGreen: sgr('1;32', '22;39'),
  yellow: sgr('33', '39'),
  red: sgr('31', '39'),
  boldRed: sgr('1;31', '22;39'),
  magenta: sgr('35', '39'),
  gray: sgr('90', '39'),
  userBg: bgSgr('48;5;236'),
  cardBg: bgSgr('48;5;235'),
};

/** 构造 pi-tui Markdown 渲染组件的配色主题。 */
export function createMarkdownTheme(): MarkdownTheme {
  return {
    heading: (text) => styles.boldCyan(text),
    link: (text) => styles.underline(styles.cyan(text)),
    linkUrl: (text) => styles.gray(text),
    code: (text) => styles.yellow(text),
    codeBlock: (text) => styles.green(text),
    codeBlockBorder: (text) => styles.gray(text),
    quote: (text) => styles.italic(styles.gray(text)),
    quoteBorder: (text) => styles.cyan(text),
    hr: (text) => styles.gray(text),
    listBullet: (text) => styles.cyan(text),
    bold: (text) => styles.bold(text),
    italic: (text) => styles.italic(text),
    strikethrough: (text) => styles.strikethrough(text),
    underline: (text) => styles.underline(text),
    codeBlockIndent: '  ',
  };
}

/** 构造自动补全下拉列表的配色主题。 */
export function createSelectListTheme(): SelectListTheme {
  return {
    selectedPrefix: (text) => styles.boldCyan(text),
    selectedText: (text) => styles.bold(text),
    description: (text) => styles.gray(text),
    scrollInfo: (text) => styles.gray(text),
    noMatch: (text) => styles.gray(text),
  };
}

/** 构造多行输入框 Editor 的边框与自动补全主题。 */
export function createEditorTheme(): EditorTheme {
  return {
    borderColor: (text) => styles.cyan(text),
    selectList: createSelectListTheme(),
  };
}
