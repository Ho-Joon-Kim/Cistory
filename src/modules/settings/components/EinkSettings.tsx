"use client";

import { toast } from "sonner";
import { getAppUrl } from "@/lib/utils";
import { useEinkKey } from "../hooks";
import { ApiKeyPanel } from "./panel";

interface EinkSettingsProps {
  hasKey: boolean;
}

export function EinkSettings({ hasKey }: EinkSettingsProps) {
  const { hasEinkKey, newKey, isGenerating, isRevoking, generate, revoke } = useEinkKey(hasKey);

  const handleGenerate = async () => {
    if (
      hasEinkKey &&
      !window.confirm(
        "e-ink 대시보드 토큰를 재생성할까요? 기존 키는 즉시 사용할 수 없게 되어 e-ink 기기의 이미지 주소를 바꿔야 해요."
      )
    )
      return;
    const success = await generate();
    toast[success ? "success" : "error"](
      success ? "API 키가 생성됐어요." : "API 키를 생성하지 못했어요. 잠시 후 다시 시도해 주세요."
    );
  };
  const handleRevoke = async () => {
    if (
      !window.confirm(
        "e-ink 대시보드 토큰를 삭제할까요? e-ink 기기가 더 이상 이미지를 받을 수 없어요."
      )
    )
      return;
    const success = await revoke();
    toast[success ? "success" : "error"](
      success ? "API 키가 삭제됐어요." : "API 키를 삭제하지 못했어요. 잠시 후 다시 시도해 주세요."
    );
  };
  return (
    <ApiKeyPanel
      description="e-ink 패널이 받아 갈 일정·할 일·컨디션 대시보드 이미지(PNG)의 접근 토큰이에요."
      hasKey={hasEinkKey}
      newKey={newKey}
      prefix="ei_"
      isGenerating={isGenerating}
      isRevoking={isRevoking}
      onGenerate={handleGenerate}
      onRevoke={handleRevoke}
      endpoint={`${getAppUrl()}/api/eink/dashboard.png?token=`}
      guideTitle="e-ink 기기 설정"
      guide={
        <span>
          기기의 이미지 URL에 아래 주소를 넣으세요. 가로(기본)는 1872×1404이고, 세로는 주소 끝에
          &orientation=portrait를 붙여요.
        </span>
      }
    />
  );
}
