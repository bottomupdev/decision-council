import { freezeReport } from "./report.mjs";

export const sampleGuide = Object.freeze({
  title: "워크숍 일정 검토",
  narrative: "팀 워크숍을 월요일 오후와 금요일 오후 중 언제 열지 정하고 싶어요. 설문에 답한 12명 중 월요일에는 11명, 금요일에는 10명이 참석할 수 있어요. 월요일에 열면 결과를 화요일에 공유하고, 금요일에 열면 당일에 공유할 수 있어요. 참석 인원을 가장 중요하게 보고, 결과를 얼마나 빨리 공유할 수 있는지도 비교해 주세요.",
  question: "워크숍을 월요일 오후와 금요일 오후 중 언제 열까요?",
  criteria: "참석 인원을 우선하고 결과 공유 시점도 비교합니다.",
  options: ["월요일 오후", "금요일 오후"],
  materials: "팀 설문 응답 12명. 월요일 오후 11명 참석 가능, 화요일 결과 공유. 금요일 오후 10명 참석 가능, 당일 결과 공유.",
  check: "참석 인원이 우선 기준이고 월요일 11명·금요일 10명이라는 근거와 각각의 공유 시점이 들어갔는지 살펴봅니다."
});

export const sampleReport = freezeReport({
  version: "r1",
  title: sampleGuide.title,
  narrative: "월요일 오후를 잠정 권고합니다. 참석 인원을 우선하면 월요일 11명이 금요일 10명보다 많습니다. 금요일에는 워크숍 당일 결과를 공유할 수 있습니다.",
  options: sampleGuide.options.map((label, index) => ({ id: "P" + (index + 1), label })),
  positions: [
    { participant: "openai", option_id: "P1", reason: "월요일에 한 명 더 참석할 수 있고 참석 인원이 우선입니다.", conditions: [] },
    { participant: "claude", option_id: "P1", reason: "결과 공유는 화요일이지만 참석 인원을 먼저 고려하면 월요일이 적합합니다.", conditions: [] }
  ],
  provisional: { option_id: "P1", conditions: [] },
  implementation_plans: [{ option_id: "P1", steps: [
    { phase: "일정 확정", deliverable: "참석자 명단과 일정 공지", role: "워크숍 주최자",
      pass_criteria: "예정한 참석 인원 11명을 확인했습니다. 인원이 줄면 금요일과 다시 비교합니다.", evidence_ids: [] },
    { phase: "결과 공유", deliverable: "워크숍 요약과 후속 작업 목록", role: "진행자",
      pass_criteria: "화요일 공유 전에 각 후속 작업의 담당자를 확인했습니다.", evidence_ids: [] }
  ] }],
  claims: [
    {
      id: "C1",
      raised_by: "claude",
      type: "priority",
      claim: "참석 인원을 공유 속도보다 우선합니다.",
      evidence: "사용자가 참석 인원을 먼저 비교하라고 지정했습니다.",
      responses: [
        {
          participant: "openai",
          disposition: "accepted",
          qualification: "금요일은 워크숍 당일, 월요일은 다음 날 결과를 공유할 수 있습니다.",
          evidence: sampleGuide.materials
        }
      ]
    }
  ]
});
