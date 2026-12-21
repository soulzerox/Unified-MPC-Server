# คู่มือการใช้งาน Unified-MPC-Server (Thai User Manual)

Unified-MPC-Server คือระบบบริหารจัดการ Model Context Protocol (MCP) และ Senior Engineering Harness รุ่นใหม่ ออกแบบสำหรับระบบปฏิบัติการ Linux Ubuntu โดยเฉพาะ (100% Linux Native) ทำงานแบบ Local-First และเป็นศูนย์กลาง (Single Source of Truth) ในการจัดการ Tools, Skills, Rules และ Policies ข้ามสภาพแวดล้อม AI IDE หลากหลายค่าย

---

## สารบัญ

1. [ภาพรวมและความสามารถหลัก](#1-ภาพรวมและความสามารถหลัก)
2. [การเตรียมสภาพแวดล้อมและการติดตั้ง](#2-การเตรียมสภาพแวดล้อมและการติดตั้ง)
3. [คู่มือคำสั่ง CLI ทั้งหมด](#3-คู่มือคำสั่ง-cli-ทั้งหมด)
4. [ระบบ Web Control Plane และ Dashboard](#4-ระบบ-web-control-plane-และ-dashboard)
5. [การซิงค์นโยบาย Multi-IDE และ Runtime Policy แบบ P1–Pn](#5-การซิงค์นโยบาย-multi-ide-และ-runtime-policy-แบบ-p1pn)
6. [การตั้งค่า Service บน Ubuntu ด้วย Systemd](#6-การตั้งค่า-service-บน-ubuntu-ด้วย-systemd)
7. [การทดสอบและการตรวจสอบความถูกต้องของระบบ](#7-การทดสอบและการตรวจสอบความถูกต้องของระบบ)

---

## 1. ภาพรวมและความสามารถหลัก

- **Linux Ubuntu Native เท่านั้น**: Linux Ubuntu เป็นเป้าหมายการติดตั้งเดียวที่รองรับ; branch ของ Windows/macOS ที่ยังเหลือในโค้ดเป็น defensive และไม่รองรับ (เช่น backend `schtasks.exe` ที่ถูกกันด้วย `platform !== 'win32'`) ระบบไม่ใช้ Electron GUI และทำงานผ่าน Node.js LTS กับมาตรฐาน POSIX XDG Directory.
- **Bifurcated Ingestion Engine**: แยกกระบวนการติดตั้งอย่างชัดเจนระหว่าง Agent Skill Markdown (`SKILL.md`) และ External MCP Server (`stdio`/`sse`/`http`).
- **Zero-Artifact Pruning**: ลบการตั้งค่าและไฟล์ที่ไม่ได้ใช้งานอย่างสมบูรณ์แบบ ไม่ทิ้งขยะตกค้างในระบบ.
- **Single Source of Truth Multi-IDE Sync**: ซิงค์ Rules และ MCP Config ไปยัง 8 สภาพแวดล้อม AI ชั้นนำ (Antigravity, Cursor, Claude Code/Desktop, OpenCode, Freebuff, Cline, OMP, Codex) พร้อม target `agents` สำหรับ workspace `AGENTS.md`.
- **User-Editable P1–Pn Runtime Policy**: ผู้ใช้แก้ไข เพิ่ม/ลบ และจัดลำดับการทำงานได้เอง โดย Policy ID คงที่ ส่วน P1–Pn คืออันดับการทำงานปัจจุบัน.
- **Gated Remote Gateway**: ระบบเชื่อมต่อ Remote Bridge ปลอดภัยด้วย 5-State Machine และเงื่อนไข Hard Gating.

---

## 2. การเตรียมสภาพแวดล้อมและการติดตั้ง

### ข้อกำหนดของระบบ
- **OS**: Ubuntu Linux 22.04 LTS หรือ 24.04 LTS
- **Node.js**: เวอร์ชัน `>=22.0.0` (ต้องมี `node:sqlite`)
- **Package Manager**: pnpm (ผ่าน Corepack)

### ขั้นตอนการ Build โปรเจกต์
```bash
# 1. เปิดใช้งาน Corepack และ pnpm
corepack enable
corepack prepare pnpm@latest --activate

# 2. ติดตั้ง dependencies ทั้งหมดใน Monorepo
pnpm install

# 3. คอมไพล์โค้ด TypeScript ทั้ง 21 packages
pnpm build

# 4. ทดสอบความพร้อมของระบบ
pnpm cli doctor
```

---

## 3. คู่มือคำสั่ง CLI ทั้งหมด

ไบนารี CLI (`apps/cli`) สามารถเรียกใช้ผ่าน `pnpm cli <subcommand>` หรือลิงก์ผ่าน `unified-mpc`:

### 3.1 ตรวจสอบสถานะระบบ (`status`)
แสดงจำนวน workspace ที่ลงทะเบียนไว้ในฐานข้อมูล (การวินิจฉัยเชิงลึกใช้ `doctor`):
```bash
pnpm cli status
```

### 3.2 วินิจฉัยสภาพแวดล้อม (`doctor`)
รัน probe 7 ตัวของ runtime: OS, database, git, ripgrep, workspace ที่ลงทะเบียนไว้, MCP port และ Codex (ไม่ได้ตรวจไฟล์ config ของ IDE):
```bash
pnpm cli doctor
```

### 3.3 ซิงค์นโยบายไปยัง IDE (`sync`)
นำเข้าและคอมไพล์ Runtime Policy แบบ P1–Pn ตามลำดับที่ผู้ใช้บันทึกไว้ไปยังไฟล์ Rules ของ IDE ทุกตัว:
```bash
# ซิงค์ IDE ทั้งหมดพร้อมกัน
pnpm cli sync

# ซิงค์เฉพาะ IDE ที่ระบุ (คั่นด้วย comma)
pnpm cli sync --targets cursor,cline,antigravity
```

### 3.4 ติดตั้ง Extensions (`install`)
ใช้ Bifurcated Engine เพื่อติดตั้ง Skill หรือ MCP Server:

**ติดตั้ง Skill:**
```bash
pnpm cli install skill my-skill ./path/to/my-skill --targets unified-mpc
```

**ติดตั้ง MCP Server:**
```bash
pnpm cli install server sqlite-db \
  --transport stdio \
  --command npx \
  --args "-y,mcp-server-sqlite,--db,/tmp/test.db" \
  --targets cursor \
  --extension-scope client-local --user-confirmed
```

### 3.5 ลบส่วนขยายที่ไม่ใช้งาน (`prune`)
ล้างข้อมูล Skill หรือ Server ออกจากระบบอย่างปลอดภัย:
```bash
# ลบจาก canonical Unified store (ค่าเริ่มต้น)
pnpm cli prune skill obsolete-skill
pnpm cli prune server deprecated-server

# ลบเจาะจง legacy client targets ต้องเปิด escape hatch ชัดเจน
pnpm cli prune skill obsolete-skill --targets all --extension-scope client-local --user-confirmed
```

### 3.6 เริ่มต้น Web Control Plane (`web`)
รันเซอร์เวอร์หน้าเว็บ Dashboard และ REST API สำหรับควบคุมระบบ:
```bash
# Dashboard ใช้พอร์ตเริ่มต้น 3000
pnpm cli web

# รันบนพอร์ตที่กำหนดเอง
pnpm cli web --port 8080
```

> MCP Streamable HTTP เป็นอีก runtime หนึ่ง โดยค่าเริ่มต้นอยู่ที่ `127.0.0.1:18765/mcp` ไม่ใช่พอร์ตเดียวกับ Dashboard

### 3.7 ตรวจสอบและรัน Tools (`tools`)
เรียกดูรายการ Tools ในระบบหรือเรียก tool โดยตรงด้วย JSON arguments:
```bash
# ดูรายการเครื่องมือทั้งหมด
pnpm cli tools list

# เรียก tool โดยชื่อและส่ง arguments เป็น JSON
pnpm cli tools call working_memory_search '{"workspaceId":"<workspace-id>","query":"current task"}'
```

### 3.8 การยืนยัน Exact-Action สำหรับ Local STDIO / CLI / IDE

Unified approval เป็น security authority เพียงหนึ่งเดียวสำหรับ governed mutation บนทุก transport ไม่มี legacy host approval provider, native dialog fallback, chat confirmation หรือ session-scoped approval grant อีกต่อไป `userConfirmed: true` เป็นเพียงความตั้งใจ (intent) ของผู้ใช้ในแชต ไม่ใช่ permission และไม่สามารถข้ามการสร้าง Unified approval request หรือการ consume ได้

พอร์ต `approvalRequestCreationPort` และ `approvalExecutionPort` เป็นแบบ opt-in ไปยัง separate-uid approval broker และจะถูก wire เฉพาะเมื่อ `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` เป็น absolute socket path เท่านั้น หากไม่ได้ตั้งค่า governed mutation จะ fail closed ด้วย `PERMISSION_REQUIRED` ที่ระบุชื่อ configuration นี้ ไม่มี fallback ไปยัง native dialog หรือ MCP stdin

Unified approval freeze exact action เดียวหรือ `tool_batch` manifest เดียว มี single-use และมีเวลา expiry จำกัด; host ทำหน้าที่เป็นเพียง presentation adapter สำหรับแสดงผลและรับ decision intent เท่านั้น ส่วน `requestNativeApprovalDialog` คงไว้เป็น helper ฝั่ง broker สำหรับแสดง dialog หลังตรวจสอบ operator credential แล้ว

ในโหมด Thai-RAG single-host (#407) HTTP runtime เป็นเจ้าของ provider data root และ stdio entrypoint จะ follow host เท่านั้นโดยไม่ elect ตัวเอง หากใช้งาน standalone stdio ที่ไม่มี HTTP host ให้ตั้ง `UNIFIED_THAI_RAG_FORWARD_ONLY=0` เพื่อให้ process นั้นเป็น owner ได้

STDIO entrypoint รองรับทั้ง MCP ยุค `2025-11-25` (เช่น Cline 4.1.17) และ modern `2026-07-28+` บน factory เดียวกัน โดยแยกความสามารถด้าน Tasks ตาม protocol era. Native Thai-RAG memory เป็น workspace-scoped และ selective; ไม่มีการบันทึก transcript ทุก turn และการเริ่ม task ใหม่ไม่ขึ้นกับ persistence ของ turn ก่อนหน้า ทั้งสองเส้นทางใช้ Unified approval boundary เดียวกัน

HTTP/Web และ generic/providerless runtime ไม่ได้รับ direct trusted-host approval adapter จาก upstream และไม่ยิ่ง inherits host approval authority ใด ๆ: packaged HTTP/Web composition ส่งเฉพาะ broker-backed approval ports ที่ caller ตั้งค่าไว้เท่านั้น หากไม่มี absolute broker socket governed mutation จะถูกปฏิเสธแบบ fail-closed เช่นเดียวกับ stdio และ headless/Web client จะเห็นสถานะ `waiting_approval` แบบ read-only จนกว่า broker จะบันทึก decision

---

## 4. ระบบ Web Control Plane และ Dashboard

เมื่อสั่งรัน `pnpm cli web` ระบบจะเปิดหน้าต่าง Web Dashboard ที่:
👉 **`http://127.0.0.1:3000/`**

### ฟีเจอร์หลักบน Web Control Plane
1. **Real-time Telemetry**: สังเกตการณ์สถานะหน่วยความจำ (RSS/Heap), Uptime, และ Traffic ของ MCP requests.
2. **Gateway State Machine**: ควบคุมการเปิด-ปิด Tunnel Bridge (Cloudflare Named Tunnels) พร้อมระบบตรวจสอบ Hard Gating:
   - ตราบใดที่สถานะยังไม่เป็น `BRIDGE_HEALTHY` ระบบจะป้องกันไม่ให้ Client เชื่อมต่อผ่าน `/api/chatgpt-web/connect` โดยตอบกลับเป็นสถานะ `412 Precondition Failed`.
3. **Loopback Only Security**: บล็อกคำขอที่มี Origin จากภายนอก localhost โดยอัตโนมัติ เพื่อความปลอดภัยสูงสุด.

---

## 5. การซิงค์นโยบาย Multi-IDE และ Runtime Policy แบบ P1–Pn

Unified-MPC-Server ใช้ Runtime Policy ที่ผู้ใช้แก้ไขและจัดลำดับใหม่ได้เอง โดย **Policy ID เป็นตัวตนคงที่** ส่วน **P1, P2, … Pn เป็นตำแหน่งการทำงานที่คำนวณจากลำดับปัจจุบัน** ดังนั้นการย้าย Policy จาก P4 ขึ้น P1 จะเปลี่ยนลำดับการทำงานจริงโดยไม่ทำให้ reference เดิมเสีย

ลำดับเริ่มต้นของระบบคือ:

| ลำดับ | Policy ID | Resource ID | ประเภท | มาตรการบังคับ | บทบาทหน้าที่ |
|---|---|---|---|---|---|
| **P1** | `session-start:ask-matt` | **`ask-matt`** | Skill | บังคับทุก Session | โหลดคำแนะนำเริ่มงานก่อนวางแผนหรือลงมือทำ |
| **P2** | `memory:workspace-selective` | **`native-memory`** | Capability | ตามความจำเป็น | ใช้ workspace-scoped memory เฉพาะสำหรับ decision, constraint, preference และ explicit recall โดยไม่บันทึกทุก turn |
| **P3** | `code:pre-edit-context` | **`native-thai-rag`** | Capability | Safety Pre-Check | ใช้ native Thai-RAG สำหรับ retrieval และบังคับ `pre_edit_context` ก่อนแก้ development artifact |
| **P4** | `code-safety:godkiller` | **`godkiller`** | MCP Server | ตามความจำเป็น | Safety analyzer เสริมสำหรับ refactor ใหญ่, migration, งาน security-sensitive หรือกรณีที่ blast radius ยังไม่ชัดเจน |
| **P5** | `optional:sequentialthinking` | **`sequentialthinking`** | MCP Server | ตามความจำเป็น | การคิดวิเคราะห์หลายขั้นสำหรับงานซับซ้อน |
| **P6** | `optional:context7` | **`context7`** | MCP Server | ตามความจำเป็น | เอกสารและตัวอย่าง API/SDK ที่ตรงเวอร์ชัน |
| **P7** | `optional:filesystem` | **`filesystem`** | MCP Server | ตามความจำเป็น | งานไฟล์แบบ Batch และข้ามโปรเจกต์ |
| **P8** | `optional:ui-skills` | **`ui-skills`** | Skill Bundle | ตามความจำเป็น | แนวทาง UI/UX และ Frontend |

ใน Web Control Plane ผู้ใช้สามารถเพิ่ม/ลบ Policy, แก้ Resource/Type/Mandatory/Enforcement/Required Tools/Directive และเปลี่ยนตำแหน่ง P ได้โดยตรง เมื่อกด Save ระบบจะเก็บ array ตามลำดับจริง และ Save & Sync จะนำลำดับเดียวกันไปสร้าง Rules ของ IDE ทุกตัว

### Runtime Harness สำหรับ ChatGPT Web

หลังเชื่อม Unified-MPC เป็น MCP connector แล้ว native memory และ Thai-RAG เป็นความสามารถที่ Unified MCP เป็นเจ้าของโดยตรง ไม่ใช่ mandatory child MCP ที่ client ต้องค้นหาหรือเชื่อมต่อ ระบบจะบังคับลำดับที่ runtime ดังนี้:

1. ก่อนแก้ source/config ครั้งแรก Client ต้องเรียก `workspace_bootstrap` พร้อม `workspaceId` ของโปรเจกต์
2. Runtime จะอ่านและสร้าง fingerprint ของ `AGENTS.md` ถ้าไฟล์หายหรืออ่านไม่ได้ bootstrap จะ fail closed
3. Runtime จะตรวจความพร้อมของ parent-owned native capabilities ตาม policy: workspace memory ใช้แบบเลือกเฉพาะและ `ON_DEMAND`; native Thai-RAG code context ใช้แบบ `SAFETY_PRE_CHECK` และ startup จะตรวจ versioned provider handshake (version, compatibility range, fingerprint, capability, `workspace_id`, index-job contract, health และ generation) ส่วน `godkiller` ไม่เป็น dependency ของ bootstrap และถูกเรียกแบบ on-demand เมื่องานมีความเสี่ยงหรือ blast radius สูง
4. MCP ที่มาจากไฟล์ใน workspace เช่น `.cursor/mcp.json` จะไม่สามารถแทนที่หรือ shadow native capabilities ของ Unified MCP ได้
5. ก่อนแก้ development artifact แต่ละ path ต้องเรียก `prepare_code_change`; preflight จะเรียก `rag_pre_edit_context` ผ่าน native Thai-RAG โดยตรง หากเป็น refactor ใหญ่, migration, งาน security-sensitive หรือ blast radius ยังไม่ชัด ให้ตั้ง `runGodkillerSafetyCheck=true` เพื่อเพิ่ม curated `godkiller/gk_task(action=edit_safe)` โดย parent จะตรวจว่าไม่ใช่ workspace-scoped shadow และ contract ไม่ drift ก่อนเรียก
6. สิทธิ์ pre-edit ใช้ได้หนึ่ง mutation ที่สำเร็จเท่านั้น จากนั้นต้องตรวจใหม่ก่อนแก้ path เดิมอีกครั้ง
7. ถ้า `AGENTS.md` ถูกแก้ระหว่าง session bootstrap เดิมจะถูกยกเลิกและต้องเรียก `workspace_bootstrap` ใหม่
8. Working memory สำหรับ ChatGPT ใช้ first-party native surface `working_memory_search` และ `working_memory_record` ภายใต้ workspace เดียวกัน ไม่ได้ยก tool จาก child `memory` ขึ้นมาไว้ใน top-level catalog

MCP `instructions` ของ Unified-MPC จะบอก flow นี้กับ Client โดยตรง แต่ enforcement อยู่ที่ `ToolRegistry` อีกชั้น ดังนั้นแม้ Client ไม่ทำตาม prompt การแก้โค้ดก็ยังถูกบล็อกก่อน mutation

เมื่อสั่ง `pnpm cli sync` ระบบจะนำตารางและข้อกำหนดนี้ไปเขียนลงในไฟล์คอนฟิกของแต่ละ IDE ภายใต้บล็อก `<!-- MCP-POLICY-START -->` ... `<!-- MCP-POLICY-END -->` โดยไม่ทับคำสั่งเดิมของผู้ใช้

---

## 6. การตั้งค่า Service บน Ubuntu ด้วย Systemd

หากต้องการให้ Unified-MPC-Server ทำงานอยู่เบื้องหลังตลอดเวลา และเริ่มทำงานใหม่อัตโนมัติเมื่อเครื่องรีบูต:

```bash
# 1. ติดตั้ง unit ทั้งสามตัว (mcp-http, web, aggregate) พร้อม script และ service.env
bash scripts/install-user-services.sh

# 2. รอบแรกจะจบด้วย CONFIG_REQUIRED และสร้าง ~/.config/unified-mpc/service.env
#    ให้ตั้งค่า UNIFIED_MPC_ROOT, UNIFIED_MPC_WORKSPACE และ PATH แบบ absolute แล้วรันซ้ำ
bash scripts/install-user-services.sh

# 3. รอผล BOOT_PERSISTENCE_READY แล้วตรวจสอบสถานะและ Log
systemctl --user status unified-mpc.service
journalctl --user -u unified-mpc.service -f
```

ตัวช่วยนี้เปิด user linger ให้เอง, enable/start aggregate unit และตรวจ child service ทั้งสองตัวก่อนรายงาน `BOOT_PERSISTENCE_READY` — ไม่ต้องคัดลอก unit ด้วยมือ.

---

## 7. การทดสอบและการตรวจสอบความถูกต้องของระบบ

โปรเจกต์มีชุดทดสอบระดับ package, integration และ runtime-contract ครอบคลุม monorepo ทั้งระบบ โดยจำนวน test cases เปลี่ยนตามรุ่น จึงควรยึดผลจากคำสั่ง verification ปัจจุบันแทนตัวเลขคงที่ในเอกสาร:

```bash
# 1. ตรวจสอบ Lint (ESLint 9 + TypeScript-ESLint)
pnpm lint

# 2. ตรวจสอบ Type Safety ทั้งหมด (TypeScript Project References)
pnpm typecheck

# 2.1 ตรวจสอบว่า dist ที่ deploy อยู่ไม่ถูกเขียนทับหลัง build
# ถ้า app ที่มี bin มี dist แต่ไม่มี build-provenance.json จะถือว่า fail (สร้างใหม่ด้วย pnpm build)
pnpm provenance:check

# 2.2 ตรวจสอบว่า generation ที่ active ของ Native Thai-RAG สมบูรณ์ทุก channel
# (parent/lexical/structural/vector) — ถ้า vector degraded pre-edit gate จะไม่เปิด
# record ของ workspace ที่ถูกปลดระวาง (worktree ถูกลบ หรือ identity ถูกแทนที่) จะถูกข้ามและรายงานแยก
pnpm rag:generation:check

# 3. รันชุดทดสอบทั้งหมด (Vitest Monorepo Test Runner)
pnpm test
```

ทุกคำสั่งจะต้องเสร็จสิ้นโดยมีผลลัพธ์ผ่าน 100% (Exit code 0, Zero errors, Zero warnings)

`pnpm typecheck` ใช้ config ที่สร้างจาก `scripts/generate-typecheck-configs.mjs` และเขียนผลลัพธ์แบบ declaration-only ลง `.typecheck/` เท่านั้น ไม่แตะ `apps/*/dist` หรือ `packages/*/dist` ของ runtime ที่ deploy อยู่ และไม่ทำให้ `build-provenance.json` คลาดเคลื่อน (ดู #456) ถ้าเพิ่ม package ใหม่ใน `tsconfig.json` ให้รัน `node scripts/generate-typecheck-configs.mjs` เพื่ออัปเดต config ก่อน


---

## อายุ Session ของ ChatGPT Web และการทำงานต่อ

Session ของ MCP ผ่าน Web เป็นสถานะชั่วคราวและหมดอายุเมื่อไม่มีการใช้งาน **1 ชั่วโมง** โดยค่าเริ่มต้น สามารถกำหนดเองได้ด้วย `UNIFIED_MPC_LEGACY_SESSION_TTL_MS` (หน่วยมิลลิวินาที) การเรียกใช้งานที่ถูกต้องจะรีเฟรชเวลา idle ใหม่

การหมดอายุหรือปิด transport จะล้างเฉพาะสถานะที่ผูกกับ session เท่านั้น **ไม่ลบ** Goal, Checkpoint หรือ worktree ที่เก็บแบบ durable เมื่อเชื่อมต่อใหม่ให้ใช้ workspace/goal identifier เดิมเพื่อ resume งานบน transport ใหม่ ไม่ควรพึ่ง transcript หรือ session เก่าเป็นแหล่งความจริง

Goal lease เป็นคนละชั้นกับ transport TTL หาก lease ยังไม่หมด ระบบจะยึดคืนได้ทันทีเฉพาะเมื่อ liveness evidence ที่เชื่อถือได้ยืนยันว่าไม่มี fenced call, blocking task หรือ scheduled worker ที่ยังเป็นเจ้าของงานอยู่ หากตรวจสอบไม่ได้หรือผลกำกวม ระบบจะ fail closed และคง lease เดิมไว้
