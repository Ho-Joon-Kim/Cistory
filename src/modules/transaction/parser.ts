/**
 * Toss notification parser
 *
 * Parses structured transaction data from Toss app notification title/text.
 *
 * Pattern 1 – 기본 출금/입금:
 *   title "6,900원 출금", text "내 토스뱅크 통장 → 쿠팡"
 *   title "1원 입금",     text "**** → 내 토스뱅크 통장"
 *
 * Pattern 2 – 송금 알림:
 *   title "김철수님이 300,000원을 보냈어요"
 *   (text는 무시 — 계좌/가맹점 정보 없음)
 *
 * Pattern 3 – 결제:
 *   title "13,900원 결제", text "토스페이머니 | 주식회사 우아한형제들"
 *   카드 결제는 본문 끝에 잔액 줄이 붙는다: "토스뱅크 체크카드 | 가게\n잔액 7,505원"
 *
 * Pattern 4 – 자동이체 완료:
 *   title "200,000원 자동이체", text "홍금숙님에게 200,000원이 자동이체되었어요."
 *   본인 계좌로의 적금·투자 이체는 메모가 붙는다: "김호준님에게 …되었어요. 주택청약"
 *   토스뱅크 자동이체는 주 통장에서 나가므로 accountName은 "내 토스뱅크 통장"으로 둔다.
 *
 * Pattern 5 – 결제 취소:
 *   title "12,800원 결제 취소", text "토스뱅크 체크카드 | 카카오T택시_가승인 잔액 N원"
 *   type "cancel" 행으로 저장하고, 같은 계좌·가맹점·금액의 원 결제를 소비에서 뺀다
 *   (택시 가승인처럼 실결제와 함께 두 번 잡히던 건). 금액 없는 "결제 취소"는 짝을
 *   특정할 수 없어 파싱하지 않는다.
 *
 * Pattern 3b – 지원금 잔액 초과 결제:
 *   title "52,870원 결제",
 *   text "가게 | 고유가 피해지원금 잔액을 초과한 36,300원은 토스뱅크 통장에서 출금됐어요. (토스뱅크 체크카드)"
 *   순서가 Pattern 3과 반대(가맹점 | 안내 문장)다. 통장에서 실제로 나간 돈은 초과분뿐이라
 *   금액은 초과분, 계좌는 괄호 안 카드(없으면 "…에서"의 출금 계좌)로 저장한다.
 */

export interface ParsedTransaction {
  type: "withdrawal" | "deposit" | "cancel";
  amount: number;
  merchant: string;
  accountName: string;
  /**
   * True when the parsed transaction is a transfer to/from the user's own
   * account (matched against ParseOptions.myName). Stored instead of being
   * filtered at parse time so the ingestion endpoint still records the event,
   * and query-layer filters can pick it up by column instead of recomputing
   * `ne(merchant, tossMyName)` on every read.
   */
  isSelfTransfer: boolean;
}

// Pattern 1: "6,900원 출금" / "1원 입금" / "요금납부 31,980원 출금" (공과금 자동납부)
const BASIC_PATTERN = /^(?:요금납부\s+)?([\d,]+)원\s+(출금|입금)$/;

// Pattern 2: "김철수님이 300,000원을 보냈어요"
const TRANSFER_RECEIVED_PATTERN = /^(.+?)님이\s+([\d,]+)원을\s+보냈어요$/;

// Pattern 3: "13,900원 결제"
const PAYMENT_PATTERN = /^([\d,]+)원\s+결제$/;

// Pattern 5: "12,800원 결제 취소"
const PAYMENT_CANCEL_PATTERN = /^([\d,]+)원\s+결제\s+취소$/;

// Pattern 4: "200,000원 자동이체" + "홍금숙님에게 200,000원이 자동이체되었어요. 메모"
const AUTO_TRANSFER_TITLE_PATTERN = /^([\d,]+)원\s+자동이체$/;
const AUTO_TRANSFER_TEXT_PATTERN = /^(.+?)님에게\s+[\d,]+원이\s+자동이체되었어요/;
const AUTO_TRANSFER_ACCOUNT = "내 토스뱅크 통장";

// Pattern 3b: "가게 | 고유가 피해지원금 잔액을 초과한 36,300원은 토스뱅크 통장에서 출금됐어요. (토스뱅크 체크카드)"
const RELIEF_OVERFLOW_PATTERN =
  /^\S.*?잔액을\s+초과한\s+([\d,]+)원은\s+(.+?)에서\s+출금됐어요\.?\s*(?:\((.+?)\))?\s*$/;

// Card receipts end with the post-payment balance ("가게\n잔액 7,505원"). It is
// account state, not part of the merchant name, and left in place it splits
// one merchant into a new name on every purchase.
const TRAILING_BALANCE_PATTERN = /\s+잔액\s+-?[\d,]+원\s*$/;

export interface ParseOptions {
  myName?: string | null;
}

type Parsed = Omit<ParsedTransaction, "isSelfTransfer">;

const toAmount = (digits: string) => Number(digits.replace(/,/g, ""));

// Pattern 1: 기본 출금/입금
function parseBasic(title: string, text: string): Parsed | null {
  const match = title.match(BASIC_PATTERN);
  if (!match) return null;

  const parts = text.split("→").map((s) => s.trim());
  if (parts.length !== 2) return null;
  const [source, destination] = parts;
  if (!source || !destination) return null;

  return match[2] === "출금"
    ? // 출금: "내 토스뱅크 통장 → 쿠팡" — source=계좌, destination=가맹점
      { type: "withdrawal", amount: toAmount(match[1]), merchant: destination, accountName: source }
    : // 입금: "**** → 내 토스뱅크 통장" — source=송금자, destination=계좌
      { type: "deposit", amount: toAmount(match[1]), merchant: source, accountName: destination };
}

// Pattern 2: 송금 수신 "OOO님이 N원을 보냈어요"
function parseTransferReceived(title: string): Parsed | null {
  const match = title.match(TRANSFER_RECEIVED_PATTERN);
  if (!match) return null;
  return {
    type: "deposit",
    amount: toAmount(match[2]),
    merchant: match[1].trim(),
    accountName: "토스",
  };
}

// Pattern 3/5: 결제 "13,900원 결제" / 결제 취소 "13,900원 결제 취소"
//   + "토스페이머니 | 주식회사 우아한형제들"
function parsePayment(title: string, text: string): Parsed | null {
  const paymentMatch = title.match(PAYMENT_PATTERN);
  const cancelMatch = paymentMatch ? null : title.match(PAYMENT_CANCEL_PATTERN);
  const match = paymentMatch ?? cancelMatch;
  if (!match) return null;

  const parts = text.split("|").map((s) => s.trim());
  if (parts.length !== 2) return null;
  const overflow = parts[1]?.match(RELIEF_OVERFLOW_PATTERN);
  if (overflow && !cancelMatch) {
    const merchant = parts[0];
    const accountName = (overflow[3] ?? overflow[2]).trim();
    if (!merchant || !accountName) return null;
    return { type: "withdrawal", amount: toAmount(overflow[1]), merchant, accountName };
  }

  const [accountName, rawMerchant] = parts;
  const merchant = rawMerchant.replace(TRAILING_BALANCE_PATTERN, "").trim();
  if (!accountName || !merchant) return null;

  return {
    type: cancelMatch ? "cancel" : "withdrawal",
    amount: toAmount(match[1]),
    merchant,
    accountName,
  };
}

// Pattern 4: 자동이체 완료 "200,000원 자동이체" + "홍금숙님에게 …자동이체되었어요."
function parseAutoTransfer(title: string, text: string): Parsed | null {
  const titleMatch = title.match(AUTO_TRANSFER_TITLE_PATTERN);
  const textMatch = titleMatch ? text.trim().match(AUTO_TRANSFER_TEXT_PATTERN) : null;
  if (!titleMatch || !textMatch) return null;
  return {
    type: "withdrawal",
    amount: toAmount(titleMatch[1]),
    merchant: textMatch[1].trim(),
    accountName: AUTO_TRANSFER_ACCOUNT,
  };
}

export function parseTossNotification(
  title: string,
  text: string,
  options?: ParseOptions
): ParsedTransaction | null {
  const trimmedTitle = title.trim();
  // Title shapes are mutually exclusive, so at most one parser can match.
  const result =
    parseBasic(trimmedTitle, text) ??
    parseTransferReceived(trimmedTitle) ??
    parsePayment(trimmedTitle, text) ??
    parseAutoTransfer(trimmedTitle, text);
  if (!result) return null;

  // Self-transfer: flag rather than drop. Downstream queries filter by
  // `isSelfTransfer=false` when excluding is wanted; spending/reparse can
  // update the flag retroactively when `tossMyName` changes.
  return {
    ...result,
    isSelfTransfer: Boolean(options?.myName && result.merchant === options.myName),
  };
}

// ── Foreign currency (외화통장 / 해외 결제) ─────────────────────────────────
//
// Title: "<amount> <ISO 4217> <action>" — "1,428 JPY 결제", "2,000.00 HKD 입금".
//   결제        text "토스뱅크 체크카드 | YOKOHAMAAKARENGA 잔액 42,436 JPY"
//               (the balance is optional — a late settlement of a 결제 예약 has none;
//               the merchant may span words or lines)
//   결제 취소   same text shape → "cancel", voiding the matching 결제
//   출금        text "토스뱅크 체크카드 해외 ATM | 계좌 잔액 48,264 JPY" (overseas ATM),
//               or the "A → B" shape of a KRW 출금
//   입금        text "<person> → 내 외화통장"
//   결제 예약   skipped: the later "결제" for the same merchant is the transaction
//   결제 실패   skipped: no money moved
//
// The parser only reads the foreign amount; conversion to KRW happens in the
// service layer (fx.ts), since it needs the payment day's exchange rate.

export type ForeignAction = "결제" | "결제 취소" | "결제 예약" | "결제 실패" | "출금" | "입금";

export interface ForeignTitle {
  currency: string;
  originalAmount: number;
  action: ForeignAction;
}

export interface ParsedForeignTransaction {
  type: "withdrawal" | "deposit" | "cancel";
  /** ISO 4217 code, upper case, never KRW. */
  currency: string;
  /** Amount in `currency` (may carry decimals, e.g. 2562.5 HKD). */
  originalAmount: number;
  merchant: string;
  accountName: string;
  isSelfTransfer: boolean;
  /** Overseas ATM cash withdrawal (counts as spending, category travel). */
  isAtmWithdrawal: boolean;
}

const FOREIGN_TITLE_PATTERN =
  /^(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s+([A-Z]{3})\s+(결제\s+취소|결제\s+예약|결제\s+실패|결제|출금|입금)$/;

// "잔액 42,436 JPY" / "계좌 잔액 48,264 JPY" at the end of a card receipt.
const FOREIGN_TRAILING_BALANCE_PATTERN = /\s+(?:계좌\s+)?잔액\s+-?[\d,]+(?:\.\d+)?\s*[A-Z]{3}\s*$/;
// "토스뱅크 체크카드 해외 ATM" — the card, then the ATM marker.
const ATM_ACCOUNT_PATTERN = /^(.*?)\s*(해외\s*ATM|ATM)$/;
export const OVERSEAS_ATM_MERCHANT = "해외 ATM";

const collapseWhitespace = (value: string) => value.replace(/\s+/g, " ").trim();

/** Reads "<amount> <CCY> <action>"; null for KRW and every other title. */
export function matchForeignTitle(title: string): ForeignTitle | null {
  const match = title.trim().match(FOREIGN_TITLE_PATTERN);
  if (!match) return null;
  const currency = match[2];
  if (currency === "KRW") return null;
  const originalAmount = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(originalAmount) || originalAmount <= 0) return null;
  return {
    currency,
    originalAmount,
    action: collapseWhitespace(match[3]) as ForeignAction,
  };
}

type ForeignParsed = Omit<ParsedForeignTransaction, "isSelfTransfer">;

function parseForeignArrow(
  head: ForeignTitle,
  text: string,
  type: "withdrawal" | "deposit"
): ForeignParsed | null {
  const parts = text.split("→").map((s) => collapseWhitespace(s));
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [source, destination] = parts;
  return type === "withdrawal"
    ? { ...base(head), type, merchant: destination, accountName: source }
    : { ...base(head), type, merchant: source, accountName: destination };
}

function base(head: ForeignTitle) {
  return {
    currency: head.currency,
    originalAmount: head.originalAmount,
    isAtmWithdrawal: false,
  };
}

function parseForeignCard(head: ForeignTitle, text: string): ForeignParsed | null {
  const pipe = text.indexOf("|");
  if (pipe < 0) return null;
  const left = collapseWhitespace(text.slice(0, pipe));
  const right = text.slice(pipe + 1);
  if (!left) return null;

  if (head.action === "출금") {
    // Overseas ATM: "토스뱅크 체크카드 해외 ATM | 계좌 잔액 48,264 JPY".
    const atm = left.match(ATM_ACCOUNT_PATTERN);
    if (!atm?.[1]) return null;
    return {
      ...base(head),
      type: "withdrawal",
      merchant: OVERSEAS_ATM_MERCHANT,
      accountName: atm[1],
      isAtmWithdrawal: true,
    };
  }

  const merchant = collapseWhitespace(right.replace(FOREIGN_TRAILING_BALANCE_PATTERN, ""));
  if (!merchant || merchant.includes("|")) return null;
  return {
    ...base(head),
    type: head.action === "결제 취소" ? "cancel" : "withdrawal",
    merchant,
    accountName: left,
  };
}

/**
 * Parses a foreign-currency Toss notification. Returns null for KRW
 * notifications, for 결제 예약 / 결제 실패 (deliberately skipped) and for any
 * shape it doesn't recognise. Pure: the KRW conversion is the caller's job.
 */
export function parseForeignTossNotification(
  title: string,
  text: string,
  options?: ParseOptions
): ParsedForeignTransaction | null {
  const head = matchForeignTitle(title);
  if (!head) return null;

  let result: ForeignParsed | null = null;
  switch (head.action) {
    case "결제":
    case "결제 취소":
      result = parseForeignCard(head, text);
      break;
    case "출금":
      result = text.includes("→")
        ? parseForeignArrow(head, text, "withdrawal")
        : parseForeignCard(head, text);
      break;
    case "입금":
      result = parseForeignArrow(head, text, "deposit");
      break;
    default:
      // 결제 예약 / 결제 실패
      return null;
  }
  if (!result) return null;
  return {
    ...result,
    isSelfTransfer: Boolean(options?.myName && result.merchant === options.myName),
  };
}

export type ParsedNotification =
  | { kind: "krw"; tx: ParsedTransaction }
  | { kind: "foreign"; tx: ParsedForeignTransaction };

/** KRW first (the established shapes), then foreign currency. */
export function parseAnyTossNotification(
  title: string,
  text: string,
  options?: ParseOptions
): ParsedNotification | null {
  const krw = parseTossNotification(title, text, options);
  if (krw) return { kind: "krw", tx: krw };
  const foreign = parseForeignTossNotification(title, text, options);
  return foreign ? { kind: "foreign", tx: foreign } : null;
}

// ── Personal-transfer detection (MCP privacy) ───────────────────────────────

/** Pattern 1 text whose destination is one of the user's own accounts: "… → 내 토스뱅크 통장". */
const TO_OWN_ACCOUNT_TEXT_PATTERN = /→\s*내\s[^→]*통장\s*$/;

export interface TransferEvidence {
  rawTitle?: string | null;
  rawText?: string | null;
  isSelfTransfer?: boolean | null;
}

/**
 * Whether a stored transaction is a person-to-person transfer, i.e. its
 * `merchant` holds a person's name rather than a business. Recognised from the
 * raw notification with the parser's own patterns:
 *
 *  - Pattern 2 송금 수신 ("김철수님이 300,000원을 보냈어요"),
 *  - Pattern 4 자동이체 ("200,000원 자동이체" — the text names the recipient),
 *  - Pattern 1 입출금 into one of the user's own accounts ("**** → 내 토스뱅크 통장",
 *    where the source is the sender); 요금납부 (bill payment) is never a transfer,
 *  - the foreign-currency 입출금 of the same shape ("2,000.00 HKD 입금",
 *    "<person> → 내 외화통장"),
 *
 * OR'd with the stored `isSelfTransfer` flag. Card payments (Pattern 3/3b/5)
 * and bill payments are not transfers. Pure; used by the MCP serializer to
 * hide counterparty names from tokens without `sensitive-read`.
 */
export function isPersonalTransfer(row: TransferEvidence): boolean {
  if (row.isSelfTransfer) return true;
  const title = (row.rawTitle ?? "").trim();
  const text = (row.rawText ?? "").trim();
  if (!title) return false;
  if (TRANSFER_RECEIVED_PATTERN.test(title)) return true;
  // The title alone is distinctive; the text only names the recipient.
  if (AUTO_TRANSFER_TITLE_PATTERN.test(title)) return true;
  // Foreign-currency 입금 into the user's own 외화통장 ("<person> → 내 외화통장").
  const foreign = matchForeignTitle(title);
  if (foreign && (foreign.action === "입금" || foreign.action === "출금")) {
    return TO_OWN_ACCOUNT_TEXT_PATTERN.test(text);
  }
  return (
    BASIC_PATTERN.test(title) &&
    !title.startsWith("요금납부") &&
    TO_OWN_ACCOUNT_TEXT_PATTERN.test(text)
  );
}
