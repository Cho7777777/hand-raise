# 거수 퀴즈

시무식 퀴즈용 모바일 거수 앱. QR 로 접속해 팀 이름을 입력하고, 사회자가 문제를 열면 가장 먼저 누른 팀이 거수권을 가져갑니다.
팀마다 거수 가능 횟수가 같고, 관리자가 진행 중에도 바꿀 수 있습니다.

## 화면

| 주소 | 용도 |
| --- | --- |
| `/#/` | 참가자 (팀 입력 → 손들기) |
| `/#/admin` | 관리자 (PIN, 문제 열기·마감, 횟수 조정, 팀 관리) |
| `/#/screen` | 대형 화면 (QR 코드, 거수 확정 팀, 팀별 남은 횟수) |

## 규칙

- 선착순은 **DB 함수**가 판정합니다. 열린 라운드의 첫 요청만 성공하고, 같은 갱신에서 라운드가 닫히며 해당 팀 횟수가 1 차감됩니다.
- 남은 횟수 = `팀당 총 횟수 − 사용한 횟수`. 총 횟수를 바꿔도 사용한 횟수는 유지되고 남은 횟수만 다시 계산됩니다.
- 같은 팀 이름(대소문자·공백 무시)은 같은 팀으로 합쳐집니다. 한 테이블의 여러 명이 동시에 눌러도 팀 단위로 한 번만 차감됩니다.

## 권한

| 동작 | 누가 |
| --- | --- |
| 팀 입장, 거수, 상태 보기 | 누구나 |
| 라운드 열기·마감, 팀당 횟수 변경, 횟수 복구, 팀 삭제, 초기화 | **PIN 을 아는 관리자만** (서버가 검증) |

- 테이블은 읽기만 공개되고, 쓰기는 `supabase/schema.sql` 의 함수로만 가능합니다. 브라우저 콘솔에서 직접 테이블을 고치거나 관리자 함수를 PIN 없이 호출해도 거부됩니다.
- PIN 은 DB 의 `game_secret` 테이블에만 있고 빌드 결과물에 들어가지 않습니다. 8번 틀리면 60초간 잠깁니다.
- 한계: PIN 은 숫자·문자 한 개로 된 공유 비밀번호입니다. 추측하기 어려운 6자리 이상을 쓰고, 무대 화면에 노출하지 마세요.

## 개발

```bash
pnpm install
pnpm test        # 게임 규칙 + SQL 함수 테스트 (PGlite, 서버 불필요)
pnpm typecheck
pnpm dev         # VITE_SUPABASE_* 가 비어 있으면 로컬 데모 모드
```

로컬 데모 모드는 같은 브라우저의 탭끼리만 동기화되고 PIN 도 브라우저에서만 확인합니다. 화면 확인용입니다.

## 배포

### 1. Supabase

1. [supabase.com](https://supabase.com) 에 GitHub 계정으로 가입하고 새 프로젝트를 만듭니다. (리전은 Northeast Asia - Seoul 권장)
2. **SQL Editor → New query** 에 `supabase/schema.sql` 전체를 붙여 넣고 **Run** 합니다.
3. **PIN 을 바꿉니다.** 같은 SQL Editor 에서 아래를 실행하세요. (이 값은 코드나 깃에 남지 않습니다)
   ```sql
   update game_secret set pin = '여기에-원하는-PIN';
   ```
4. **Project Settings → API** 에서 `Project URL` 과 `anon public` 키를 복사해 둡니다.

### 2. GitHub

1. 저장소를 만들고 push 합니다.
2. **Settings → Secrets and variables → Actions → Variables** 에 등록합니다.
   - `VITE_SUPABASE_URL` : Project URL
   - `VITE_SUPABASE_ANON_KEY` : anon public 키
3. **Settings → Pages → Source** 를 **GitHub Actions** 로 설정합니다. (이미 push 했다면 Actions 탭에서 `Deploy to GitHub Pages` 를 수동 실행)

### 3. 행사 전 점검

- `…/#/admin` 에서 PIN 으로 들어가 문제를 열고, 폰 두세 대로 거수해 봅니다.
- 무료 프로젝트는 일주일가량 활동이 없으면 일시 정지될 수 있으니 행사 당일 아침에 한 번 열어 보세요.
- 행사가 끝나면 Supabase 프로젝트를 삭제하세요.
