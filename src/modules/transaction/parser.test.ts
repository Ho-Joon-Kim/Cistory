import { describe, expect, it } from "vitest";
import {
  isPersonalTransfer,
  matchForeignTitle,
  parseAnyTossNotification,
  parseForeignTossNotification,
  parseTossNotification,
} from "./parser";

describe("parseTossNotification", () => {
  it("parses a basic withdrawal (계좌 → 가맹점)", () => {
    expect(parseTossNotification("6,900원 출금", "내 토스뱅크 통장 → 쿠팡")).toEqual({
      type: "withdrawal",
      amount: 6900,
      merchant: "쿠팡",
      accountName: "내 토스뱅크 통장",
      isSelfTransfer: false,
    });
  });

  it("parses a basic deposit (송금자 → 계좌)", () => {
    expect(parseTossNotification("1원 입금", "**** → 내 토스뱅크 통장")).toEqual({
      type: "deposit",
      amount: 1,
      merchant: "****",
      accountName: "내 토스뱅크 통장",
      isSelfTransfer: false,
    });
  });

  it("parses a transfer-received notification", () => {
    expect(parseTossNotification("김철수님이 300,000원을 보냈어요", "")).toEqual({
      type: "deposit",
      amount: 300000,
      merchant: "김철수",
      accountName: "토스",
      isSelfTransfer: false,
    });
  });

  it("parses a payment (토스페이머니 | 가맹점)", () => {
    expect(parseTossNotification("13,900원 결제", "토스페이머니 | 주식회사 우아한형제들")).toEqual({
      type: "withdrawal",
      amount: 13900,
      merchant: "주식회사 우아한형제들",
      accountName: "토스페이머니",
      isSelfTransfer: false,
    });
  });

  it("flags a self-transfer when the counterparty matches myName", () => {
    const result = parseTossNotification("홍길동님이 5,000원을 보냈어요", "", { myName: "홍길동" });
    expect(result?.isSelfTransfer).toBe(true);
  });

  it("does not flag a self-transfer for a different counterparty", () => {
    const result = parseTossNotification("김철수님이 5,000원을 보냈어요", "", { myName: "홍길동" });
    expect(result?.isSelfTransfer).toBe(false);
  });

  it("returns null for an unrecognized title", () => {
    expect(parseTossNotification("토스 알림", "본문")).toBeNull();
  });

  it("returns null when a withdrawal body has no source→destination split", () => {
    expect(parseTossNotification("6,900원 출금", "화살표 없는 본문")).toBeNull();
  });

  it("returns null when a payment body has no account|merchant split", () => {
    expect(parseTossNotification("13,900원 결제", "구분자 없는 본문")).toBeNull();
  });

  // Characterization: parser.ts:62 requires exactly one '→' (parts.length !== 2).
  // A body with two or more arrows — e.g. a merchant name containing '→' — is
  // silently dropped as null rather than parsed or reported.
  it("silently returns null when a withdrawal body contains two or more '→'", () => {
    expect(parseTossNotification("6,900원 출금", "내 토스뱅크 통장 → 상점A → 지점B")).toBeNull();
  });

  // Same shape for Pattern 3: a merchant name containing '|' splits into 3 parts.
  it("silently returns null when a payment body contains two or more '|'", () => {
    expect(parseTossNotification("13,900원 결제", "토스페이머니 | 회사 | 지점")).toBeNull();
  });

  it("returns null for an empty title", () => {
    expect(parseTossNotification("", "내 토스뱅크 통장 → 쿠팡")).toBeNull();
  });

  it("parses a million-scale amount with multiple comma groups", () => {
    expect(parseTossNotification("1,234,567원 출금", "내 토스뱅크 통장 → 자동차딜러")).toEqual({
      type: "withdrawal",
      amount: 1234567,
      merchant: "자동차딜러",
      accountName: "내 토스뱅크 통장",
      isSelfTransfer: false,
    });
  });

  it("returns null when the arrow destination is empty", () => {
    expect(parseTossNotification("6,900원 출금", "내 토스뱅크 통장 → ")).toBeNull();
  });

  it("parses a bill auto-payment titled 요금납부", () => {
    expect(parseTossNotification("요금납부 31,980원 출금", "내 토스뱅크 통장 → 9월전기료")).toEqual(
      {
        type: "withdrawal",
        amount: 31980,
        merchant: "9월전기료",
        accountName: "내 토스뱅크 통장",
        isSelfTransfer: false,
      }
    );
  });

  it("strips the trailing balance line from a card payment merchant", () => {
    expect(
      parseTossNotification("162,500원 결제", "토스뱅크 체크카드 | 갓포아키제주도점\n잔액 49,034원")
    ).toEqual({
      type: "withdrawal",
      amount: 162500,
      merchant: "갓포아키제주도점",
      accountName: "토스뱅크 체크카드",
      isSelfTransfer: false,
    });
    expect(
      parseTossNotification("49,000원 결제", "토스뱅크 체크카드 | 정기과금_카카오페이 잔액 111원")
        ?.merchant
    ).toBe("정기과금_카카오페이");
  });

  it("keeps a merchant whose own name contains 잔액", () => {
    expect(
      parseTossNotification("5,000원 결제", "토스뱅크 체크카드 | 잔액부족카페")?.merchant
    ).toBe("잔액부족카페");
  });

  it("parses a completed auto-transfer to another person as a withdrawal", () => {
    expect(
      parseTossNotification("200,000원 자동이체", "홍금숙님에게 200,000원이 자동이체되었어요.", {
        myName: "김호준",
      })
    ).toEqual({
      type: "withdrawal",
      amount: 200000,
      merchant: "홍금숙",
      accountName: "내 토스뱅크 통장",
      isSelfTransfer: false,
    });
  });

  it("keeps the (모임통장) suffix on an auto-transfer recipient", () => {
    expect(
      parseTossNotification(
        "100,000원 자동이체",
        "김지현(모임통장)님에게 100,000원이 자동이체되었어요."
      )?.merchant
    ).toBe("김지현(모임통장)");
  });

  it("flags an auto-transfer to the user's own savings account as a self-transfer", () => {
    expect(
      parseTossNotification(
        "700,000원 자동이체",
        "김호준님에게 700,000원이 자동이체되었어요. KB청년도약계좌",
        { myName: "김호준" }
      )
    ).toEqual({
      type: "withdrawal",
      amount: 700000,
      merchant: "김호준",
      accountName: "내 토스뱅크 통장",
      isSelfTransfer: true,
    });
  });

  it("ignores auto-transfer reminders and failures", () => {
    expect(
      parseTossNotification("자동이체 안내", "내일 박주성선배님에게 20,000원 보낼게요.")
    ).toBeNull();
    expect(
      parseTossNotification("자동이체 실패", "박주성선배님에게 20,000원을 자동이체하지 못했어요.")
    ).toBeNull();
    expect(parseTossNotification("200,000원 자동이체", "내일 자동이체 예정이에요")).toBeNull();
  });

  it("parses a payment cancellation as a cancel row with the balance stripped", () => {
    expect(
      parseTossNotification(
        "12,800원 결제 취소",
        "토스뱅크 체크카드 | 카카오T택시_가승인 잔액 30,100원"
      )
    ).toEqual({
      type: "cancel",
      amount: 12800,
      merchant: "카카오T택시_가승인",
      accountName: "토스뱅크 체크카드",
      isSelfTransfer: false,
    });
  });

  it("parses a relief-fund overflow payment as the card withdrawal of the overflow amount", () => {
    // 지원금 잔액을 넘긴 결제: 본문이 "가맹점 | 안내 문장 (카드)" 순서로 와서,
    // 앞쪽을 계좌로 읽으면 가맹점이 계좌 목록에 들어간다. 통장에서 실제로 나간
    // 금액은 초과분뿐이고 나머지는 지원금이 냈다.
    expect(
      parseTossNotification(
        "52,870원 결제",
        "더 더치 치즈앤모어 강남구청점 | 고유가 피해지원금 잔액을 초과한 36,300원은 토스뱅크 통장에서 출금됐어요. (토스뱅크 체크카드)"
      )
    ).toEqual({
      type: "withdrawal",
      amount: 36300,
      merchant: "더 더치 치즈앤모어 강남구청점",
      accountName: "토스뱅크 체크카드",
      isSelfTransfer: false,
    });
  });

  it("does not read a relief-fund notice sentence as a merchant", () => {
    const parsed = parseTossNotification(
      "10,000원 결제",
      "가게 | 지원금 잔액을 초과한 2,000원은 토스뱅크 통장에서 출금됐어요."
    );
    expect(parsed?.accountName).not.toBe("가게");
    expect(parsed?.merchant ?? "").not.toContain("출금됐어요");
  });

  it("does not parse an amount-less 결제 취소 that cannot be matched to a payment", () => {
    expect(parseTossNotification("결제 취소", "계좌 | 한국철도공사_토스 원클릭결제")).toBeNull();
  });
});

describe("isPersonalTransfer", () => {
  it("flags a received transfer (송금 수신)", () => {
    expect(
      isPersonalTransfer({ rawTitle: "김철수님이 300,000원을 보냈어요", rawText: "메모" })
    ).toBe(true);
  });

  it("flags an auto-transfer (자동이체) to a person", () => {
    expect(
      isPersonalTransfer({
        rawTitle: "200,000원 자동이체",
        rawText: "홍금숙님에게 200,000원이 자동이체되었어요.",
      })
    ).toBe(true);
  });

  it("flags a deposit into my own account (→ 내 … 통장)", () => {
    expect(isPersonalTransfer({ rawTitle: "1원 입금", rawText: "홍길동 → 내 토스뱅크 통장" })).toBe(
      true
    );
    expect(
      isPersonalTransfer({ rawTitle: "50,000원 출금", rawText: "내 토스뱅크 통장 → 내 저축 통장" })
    ).toBe(true);
  });

  it("flags anything stored as a self transfer", () => {
    expect(
      isPersonalTransfer({
        rawTitle: "6,900원 출금",
        rawText: "내 통장 → 쿠팡",
        isSelfTransfer: true,
      })
    ).toBe(true);
  });

  it("does not flag card payments", () => {
    expect(
      isPersonalTransfer({
        rawTitle: "13,900원 결제",
        rawText: "토스페이머니 | 주식회사 우아한형제들",
      })
    ).toBe(false);
    expect(
      isPersonalTransfer({
        rawTitle: "12,800원 결제 취소",
        rawText: "토스뱅크 체크카드 | 카카오T택시_가승인 잔액 1,000원",
      })
    ).toBe(false);
  });

  it("does not flag bill payments or withdrawals to a merchant", () => {
    expect(
      isPersonalTransfer({ rawTitle: "요금납부 31,980원 출금", rawText: "내 토스뱅크 통장 → KT" })
    ).toBe(false);
    expect(
      isPersonalTransfer({ rawTitle: "6,900원 출금", rawText: "내 토스뱅크 통장 → 쿠팡" })
    ).toBe(false);
  });

  it("does not flag rows without a raw title", () => {
    expect(isPersonalTransfer({})).toBe(false);
  });
});

describe("parseForeignTossNotification", () => {
  const card = "토스뱅크 체크카드";

  it("parses a foreign card payment and strips the foreign balance", () => {
    expect(
      parseForeignTossNotification("1,428 JPY 결제", `${card} | YOKOHAMAAKARENGA 잔액 42,436 JPY`)
    ).toEqual({
      type: "withdrawal",
      currency: "JPY",
      originalAmount: 1428,
      merchant: "YOKOHAMAAKARENGA",
      accountName: card,
      isSelfTransfer: false,
      isAtmWithdrawal: false,
    });
  });

  it.each([
    ["SHINYOKOHAMA RAMEN MUS 잔액 30,000 JPY", "SHINYOKOHAMA RAMEN MUS"],
    ["SQ*BAR SHINJUKU WHISKY 잔액 1,200 JPY", "SQ*BAR SHINJUKU WHISKY"],
    ["D MEGA DONQUIJOTE SHIB 잔액 9 JPY", "D MEGA DONQUIJOTE SHIB"],
    // Late settlement of a 결제 예약: no balance at all.
    ["BAR LIVET", "BAR LIVET"],
  ])("keeps a multi-word merchant: %s", (body, merchant) => {
    expect(parseForeignTossNotification("13,700 JPY 결제", `${card} | ${body}`)?.merchant).toBe(
      merchant
    );
  });

  it("collapses a multi-line merchant and reads decimal amounts", () => {
    const parsed = parseForeignTossNotification(
      "2,562.50 HKD 결제",
      `${card} | EFTPAY*HAKDEI\nKOWLOON BAY\n잔액 1,234.56 HKD`
    );
    expect(parsed).toMatchObject({
      currency: "HKD",
      originalAmount: 2562.5,
      merchant: "EFTPAY*HAKDEI KOWLOON BAY",
    });
  });

  it("parses an overseas ATM withdrawal as cash spending", () => {
    expect(
      parseForeignTossNotification("10,000 JPY 출금", `${card} 해외 ATM | 계좌 잔액 48,264 JPY`)
    ).toEqual({
      type: "withdrawal",
      currency: "JPY",
      originalAmount: 10000,
      merchant: "해외 ATM",
      accountName: card,
      isSelfTransfer: false,
      isAtmWithdrawal: true,
    });
  });

  it("parses a deposit from a person into the 외화통장", () => {
    expect(parseForeignTossNotification("2,000.00 HKD 입금", "김철수 → 내 외화통장")).toEqual({
      type: "deposit",
      currency: "HKD",
      originalAmount: 2000,
      merchant: "김철수",
      accountName: "내 외화통장",
      isSelfTransfer: false,
      isAtmWithdrawal: false,
    });
  });

  it("flags a foreign deposit from myself as a self-transfer", () => {
    expect(
      parseForeignTossNotification("100 USD 입금", "홍길동 → 내 외화통장", { myName: "홍길동" })
        ?.isSelfTransfer
    ).toBe(true);
  });

  it("parses a foreign payment cancellation as a cancel row", () => {
    expect(
      parseForeignTossNotification(
        "1,428 JPY 결제 취소",
        `${card} | YOKOHAMAAKARENGA 잔액 43,864 JPY`
      )
    ).toMatchObject({
      type: "cancel",
      currency: "JPY",
      originalAmount: 1428,
      merchant: "YOKOHAMAAKARENGA",
    });
  });

  it("skips pending (결제 예약) and failed (결제 실패) payments", () => {
    expect(
      parseForeignTossNotification(
        "13,700 JPY 결제 예약",
        "토스뱅크 체크카드로 BAR LIVET에서 쓴 돈은 나중에 출금될 거예요."
      )
    ).toBeNull();
    expect(
      parseForeignTossNotification(
        "18,940 JPY 결제 실패",
        `${card} | NARITAKUUKOU 외화통장의 잔액이 부족해요.`
      )
    ).toBeNull();
    expect(matchForeignTitle("13,700 JPY 결제 예약")).toEqual({
      currency: "JPY",
      originalAmount: 13700,
      action: "결제 예약",
    });
  });

  it("parses an unknown but well-formed currency code (conversion decides support)", () => {
    expect(parseForeignTossNotification("12.50 XYZ 결제", `${card} | SHOP`)).toMatchObject({
      currency: "XYZ",
      originalAmount: 12.5,
    });
  });

  it.each([
    ["내 JPY 알림", ""],
    ["외화통장 쓰는 법", "…"],
    ["토스로 해외에서 결제하기", ""],
    ["자동 환전", "10,000 JPY를 샀어요"],
    ["1,000 jpy 결제", `${card} | SHOP`],
    ["1,000 KRW 결제", `${card} | SHOP`],
    ["1,428 JPY 결제", "토스뱅크 체크카드 YOKOHAMA"],
    ["10,000 JPY 출금", `${card} | 계좌 잔액 1 JPY`],
    ["0 JPY 결제", `${card} | SHOP`],
  ])("ignores noise and malformed shapes: %s", (title, text) => {
    expect(parseForeignTossNotification(title, text)).toBeNull();
  });

  it("leaves KRW notifications to the KRW parser", () => {
    expect(parseForeignTossNotification("13,900원 결제", "토스페이머니 | 가게")).toBeNull();
    expect(parseTossNotification("1,428 JPY 결제", `${card} | SHOP`)).toBeNull();
  });
});

describe("parseAnyTossNotification", () => {
  it("returns KRW results unchanged and tags foreign ones", () => {
    expect(parseAnyTossNotification("6,900원 출금", "내 토스뱅크 통장 → 쿠팡")).toEqual({
      kind: "krw",
      tx: {
        type: "withdrawal",
        amount: 6900,
        merchant: "쿠팡",
        accountName: "내 토스뱅크 통장",
        isSelfTransfer: false,
      },
    });
    expect(parseAnyTossNotification("1,428 JPY 결제", "토스뱅크 체크카드 | SHOP")?.kind).toBe(
      "foreign"
    );
    expect(parseAnyTossNotification("광고", "")).toBeNull();
  });
});

describe("isPersonalTransfer (foreign currency)", () => {
  it("flags a foreign deposit into my 외화통장 and not a foreign card payment", () => {
    expect(
      isPersonalTransfer({ rawTitle: "2,000.00 HKD 입금", rawText: "김철수 → 내 외화통장" })
    ).toBe(true);
    expect(
      isPersonalTransfer({ rawTitle: "1,428 JPY 결제", rawText: "토스뱅크 체크카드 | SHOP" })
    ).toBe(false);
    expect(
      isPersonalTransfer({
        rawTitle: "10,000 JPY 출금",
        rawText: "토스뱅크 체크카드 해외 ATM | 계좌 잔액 48,264 JPY",
      })
    ).toBe(false);
  });
});
