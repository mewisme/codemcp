import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** The upper half (bytes 0x80 to 0xff) of the OEM code pages no `TextDecoder` knows; the lower half is ASCII. */
const UPPER = new Map<number, string>([
  [437, "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0"],
  [720, "\u0080\u0081éâ\u0084à\u0086çêëèïî\u008d\u008e\u008f\u0090ّْô¤ـûùءآأؤ£إئابةتثجحخدذرزسشص«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀ضطظعغفµقكلمنهوىي≡ًٌٍَُِ≈°∙·√ⁿ²■\u00a0"],
  [737, "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρσςτυφχψ░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀ωάέήϊίόύϋώΆΈΉΊΌΎΏ±≥≤ΪΫ÷≈°∙·√ⁿ²■\u00a0"],
  [775, "ĆüéāäģåćłēŖŗīŹÄÅÉæÆōöĢ¢ŚśÖÜø£Ø×¤ĀĪóŻżź”¦©®¬½¼Ł«»░▒▓│┤ĄČĘĖ╣║╗╝ĮŠ┐└┴┬├─┼ŲŪ╚╔╩╦╠═╬Žąčęėįšųūž┘┌█▄▌▐▀ÓßŌŃõÕµńĶķĻļņĒŅ’\u00ad±“¾¶§÷„°∙·¹³²■\u00a0"],
  [850, "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0"],
  [852, "ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0"],
  [855, "ђЂѓЃёЁєЄѕЅіІїЇјЈљЉњЊћЋќЌўЎџЏюЮъЪаАбБцЦдДеЕфФгГ«»░▒▓│┤хХиИ╣║╗╝йЙ┐└┴┬├─┼кК╚╔╩╦╠═╬¤лЛмМнНоОп┘┌█▄Пя▀ЯрРсСтТуУжЖвВьЬ№\u00adыЫзЗшШэЭщЩчЧ§■\u00a0"],
  [857, "ÇüéâäàåçêëèïîıÄÅÉæÆôöòûùİÖÜø£ØŞşáíóúñÑĞğ¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ºªÊËÈ\ufffdÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµ\ufffd×ÚÛÙìÿ¯´\u00ad±\ufffd¾¶§÷¸°¨·¹³²■\u00a0"],
  [862, "אבגדהוזחטיךכלםמןנסעףפץצקרשת¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0"],
]);

/** The names `TextDecoder` has for the other code pages a Windows console starts with. */
const LABELS = new Map<number, string>([[866, "ibm866"], [874, "windows-874"], [932, "shift_jis"], [936, "gbk"], [949, "euc-kr"], [950, "big5"], [1258, "windows-1258"]]);

const UTF8_PAGE = 65001;

let consolePage: { page: number | undefined } | undefined;

/** The code page a new Windows console starts with, which is what programs write that do not write UTF-8. Read once. */
export function consoleCodePage(): number | undefined {
  if (process.platform !== "win32") return undefined;
  if (consolePage === undefined) {
    let page: number | undefined;
    try {
      const reg = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "reg.exe");
      const out = execFileSync(reg, ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "OEMCP"], { encoding: "latin1", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
      page = Number(/OEMCP\s+REG_SZ\s+(\d+)/.exec(out)?.[1]) || undefined;
    } catch { /* unknown: the output is read as UTF-8 alone */ }
    consolePage = { page };
  }
  return consolePage.page;
}

interface PageDecoder {
  decode(bytes: Uint8Array | undefined, o: { stream: boolean }): string;
}

function pageDecoder(page: number | undefined): PageDecoder | undefined {
  if (page === undefined || page === UTF8_PAGE) return undefined;
  const upper = UPPER.get(page);
  if (upper !== undefined) return { decode: (bytes) => Array.from(bytes ?? [], (b) => (b < 0x80 ? String.fromCharCode(b) : upper.charAt(b - 0x80))).join("") };
  const label = LABELS.get(page);
  try {
    return label === undefined ? undefined : new TextDecoder(label);
  } catch {
    return undefined; // a host built without this encoding
  }
}

/** The length of the UTF-8 character that `lead` begins; 1 for ASCII and for a byte that begins none. */
const charLength = (lead: number): number => (lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 1);

/** Where the character starts that the end of `b` cuts off, or the length of `b` when it ends with a whole one. */
function cutCharacter(b: Uint8Array): number {
  for (let i = b.length - 1; i >= Math.max(0, b.length - 3); i--) {
    const byte = b[i] ?? 0;
    if ((byte & 0xc0) !== 0x80) return charLength(byte) > b.length - i ? i : b.length;
  }
  return b.length;
}

/** How many bytes at the start of `b` are valid UTF-8. */
function validLength(b: Uint8Array): number {
  let i = 0;
  while (i < b.length) {
    const n = charLength(b[i] ?? 0);
    if (n === 1 ? (b[i] ?? 0) >= 0x80 : !isUtf8(b.subarray(i, i + n))) return i;
    i += n;
  }
  return i;
}

const NEWLINE = 0x0a;

/**
 * Decodes one output stream of a native command: UTF-8, and from a byte that cannot be UTF-8 to the end of its line the code page of
 * the console, in which Windows programs write names and messages. Every line starts as UTF-8 again, because one command can run several
 * programs. Without such a code page an invalid byte becomes U+FFFD. A character split across chunks is held until it is whole.
 */
export class OutputDecoder {
  private utf8 = new TextDecoder("utf-8");
  /** The character the last chunk cut off; `utf8` holds it as well. */
  private held: Uint8Array = new Uint8Array(0);
  /** Decodes the rest of the current line. */
  private line: PageDecoder | undefined;
  /** There is no code page to fall back to, so nothing has to be judged. */
  private plain = false;

  /** `codePage` is asked only when a stream holds bytes that are not UTF-8. */
  constructor(private readonly codePage: () => number | undefined = consoleCodePage) {}

  push(chunk: Uint8Array): string {
    let out = "";
    let rest = chunk;
    while (rest.length > 0) {
      if (this.plain) return out + this.utf8.decode(rest, { stream: true });
      if (this.line !== undefined) {
        const end = rest.indexOf(NEWLINE) + 1;
        out += this.line.decode(end === 0 ? rest : rest.subarray(0, end), { stream: end === 0 });
        if (end === 0) return out;
        this.line = undefined;
        rest = rest.subarray(end);
        continue;
      }
      const before = this.held.length;
      const data = before === 0 ? rest : Buffer.concat([this.held, rest]);
      const whole = cutCharacter(data);
      if (isUtf8(data.subarray(0, whole))) {
        this.held = data.slice(whole);
        return out + this.utf8.decode(rest, { stream: true });
      }
      const line = pageDecoder(this.codePage());
      if (line === undefined) {
        this.plain = true;
        continue;
      }
      const valid = validLength(data);
      if (valid > before) out += this.utf8.decode(rest.subarray(0, valid - before), { stream: true });
      this.utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
      this.held = new Uint8Array(0);
      this.line = line;
      rest = data.subarray(valid);
    }
    return out;
  }

  /** The stream ended: what is still held. Two or more bytes that fit together are a character that was cut, a single one is judged like any other. */
  end(): string {
    if (this.line !== undefined) return this.line.decode(undefined, { stream: false });
    const line = this.held.length === 1 && !this.plain ? pageDecoder(this.codePage()) : undefined;
    return line === undefined ? this.utf8.decode() : line.decode(this.held, { stream: false });
  }
}
