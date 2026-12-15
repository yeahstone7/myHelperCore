import type { EditorTheme, MarkdownTheme, SelectListTheme } from '@earendil-works/pi-tui';

/** 包裹 ANSI 转义前缀与重置后缀的基础着色辅助函数。 */
function ansi(code: string): (text: string) => string {
  return (text: string) => `\x1b[${code}m${text}\x1b[0m`;
}

/** 终端基础样式函数集合（纯 ANSI 转义，零外部配色依赖，深/浅色终端均清晰可读）。 */
export const styles = {
  bold: ansi('1'),
  dim: ansi('2'),
  italic: ansi('3'),
  underline: ansi('4'),
  strikethrough: ansi('9'),
  cyan: ansi('36'),
  boldCyan: ansi('1;36'),
  green: ansi('32'),
  boldGreen: ansi('1;32'),
  yellow: ansi('33'),
  red: ansi('31'),
  boldRed: ansi('1;31'),
  magenta: ansi('35'),
  gray: ansi('90'),
  userBg: (text: string) => `\x1b[48;5;236m${text}\x1b[0m`,
  cardBg: (text: string) => `\x1b[48;5;235m${text}\x1b[0m`,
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
