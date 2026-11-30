# pi-agent-framework

pi-agent-framework là API Fastify chạy agent Pi để xử lý nhiệm vụ, đọc tệp và gọi tool, bao gồm tool từ MCP server. Mỗi lượt chạy có phiên và thư mục làm việc riêng. Kết quả là văn bản hoặc JSON theo schema bạn cấu hình.

- `/run`: gửi nhiệm vụ và chờ kết quả trong cùng yêu cầu HTTP.
- `/jobs`: đưa nhiệm vụ vào hàng đợi, nhận `jobId` rồi truy vấn trạng thái hoặc hủy.
- `/admin`: dashboard cấu hình agent, chạy thử và xem log.

## Mục đích: API xử lý task độc lập

**pi-agent-framework được thiết kế để xây API xử lý task, không phải nền tảng dựng chatbot.** Mỗi yêu cầu cung cấp một nhiệm vụ cùng dữ liệu cần thiết; hệ thống chạy agent để hoàn thành nhiệm vụ và trả kết quả. Các trường hợp sử dụng phù hợp gồm trích xuất dữ liệu, tóm tắt tài liệu, phân loại và xử lý nghiệp vụ qua tool/MCP.

- Mỗi lần gọi `/run` hoặc tạo job qua `/jobs` là một lượt xử lý độc lập với phiên Pi mới.
- API không quản lý lịch sử hội thoại, không khôi phục phiên cũ và không hỗ trợ gửi tin nhắn tiếp vào một cuộc chat nhiều lượt.
- Request nhận `task` và `files` tùy chọn; không có giao diện `messages`, `conversationId` hay `sessionId` để tiếp tục hội thoại.
- `jobId` và `runId` chỉ dùng để theo dõi job/lượt chạy, không dùng để nối ngữ cảnh giữa các yêu cầu. Log cũng không được nạp lại làm lịch sử chat.

Ví dụ: gửi task “Trích xuất nghề nghiệp từ hồ sơ này” sẽ trả kết quả cho hồ sơ đó. Gọi tiếp “Người đó có bao nhiêu năm kinh nghiệm?” là một task mới; client phải gửi lại hồ sơ hoặc ngữ cảnh cần thiết, vì hệ thống không nhớ task trước.

Trong một lượt chạy, Pi vẫn có thể gọi model và tool nhiều vòng để hoàn thành task; khi có output schema, hệ thống có thể nhắc agent nộp lại kết quả. Đây là các bước thực thi nội bộ của cùng một task, không phải hỗ trợ chat nhiều lượt giữa client và hệ thống.

## Mục lục

- [Mục đích: API xử lý task độc lập](#mục-đích-api-xử-lý-task-độc-lập)

- [Kiến trúc tổng thể](#kiến-trúc-tổng-thể)
- [Luồng hoạt động của hệ thống](#luồng-hoạt-động-của-hệ-thống)
- [Cấu trúc thư mục và vai trò các file](#cấu-trúc-thư-mục-và-vai-trò-các-file)
- [Bề mặt API](#bề-mặt-api)

- [Cài đặt và chạy](#cài-đặt-và-chạy)
- [Dashboard và cấu hình agent](#dashboard-và-cấu-hình-agent)
- [Cấu hình model](#cấu-hình-model)
- [Cấu hình MCP](#cấu-hình-mcp)
- [Whitelist và blacklist tool](#whitelist-và-blacklist-tool)
- [Output schema](#output-schema)
- [Gọi API bằng PowerShell](#gọi-api-bằng-powershell)
- [Vận hành và biến môi trường](#vận-hành-và-biến-môi-trường)
- [Xử lý lỗi thường gặp](#xử-lý-lỗi-thường-gặp)
- [Kiểm thử](#kiểm-thử)

## Kiến trúc tổng thể

Dự án là một dịch vụ Node.js/TypeScript dùng Fastify làm HTTP server và Pi SDK làm runtime cho agent. Dashboard là HTML/JavaScript thuần được chính server phục vụ. Hiện tại, một bộ cấu hình agent dùng chung cho các yêu cầu; mỗi lượt chạy tạo một phiên độc lập, không tiếp tục lịch sử hội thoại của lượt trước.

```mermaid
flowchart TD
    Client[Client API] --> HTTP[Fastify: server.ts]
    Browser[Dashboard: admin/] --> Admin[adminRoutes.ts]
    Admin --> Store[agentStore.ts]
    Store <--> Config[(agent/: cấu hình, prompt, skill, hook)]
    HTTP --> Queue[jobQueue.ts]
    Admin --> Queue
    Queue --> Runner[runAgent.ts]
    Runner --> Store
    Runner --> Workspace[runWorkspace.ts]
    Runner --> Session[sessionFactory.ts]
    Session --> Pi[Pi agent session]
    Pi <--> Model[Model provider]
    Pi <--> Builtin[Tool tích hợp]
    Pi <--> MCP[MCP server]
    Pi --> Submit[submit_result / outputSchema.ts]
    Runner --> Logs[runLogger.ts]
    Runner --> Result[Kết quả / lỗi / usage]
    Result --> Queue
```

### Các lớp và trách nhiệm

| Lớp | Trách nhiệm |
| --- | --- |
| HTTP và quản trị | Xác thực token, kiểm tra request, phục vụ dashboard, cung cấp API chạy task và quản lý cấu hình/log |
| Điều phối | Giới hạn số lượt chạy đồng thời, xếp hàng job, theo dõi trạng thái, xử lý hủy và TTL |
| Thực thi | Nạp cấu hình cho lượt chạy, tạo workspace, quản lý timeout, kết quả, usage và dọn tài nguyên |
| Tích hợp Pi | Chọn model, nạp prompt/skill/hook, đăng ký tool tích hợp, MCP và tool nộp kết quả |
| Lưu trữ | Lưu cấu hình và log trên đĩa; giữ trạng thái job trong RAM; ngữ cảnh phiên Pi chỉ phục vụ lượt chạy hiện tại |

## Luồng hoạt động của hệ thống

### 1. Khởi động

`src/index.ts` đọc biến môi trường qua `config.ts`, nạp cấu hình agent để lấy giới hạn đồng thời, tạo logger và hàng đợi, đăng ký API cùng dashboard, rồi lắng nghe tại `HOST:PORT`. Một tác vụ định kỳ mỗi 24 giờ dọn log theo cấu hình retention. Khi nhận `SIGINT` hoặc `SIGTERM`, entrypoint dừng bộ hẹn giờ và đóng HTTP server.

### 2. Nhận và điều phối nhiệm vụ

API kiểm tra Bearer token, `task` và danh sách tệp. `/run` xin một chỗ chạy ngay; nếu hết chỗ thì trả `429`. `/jobs` tạo `jobId`, xếp hàng trong bộ nhớ và trả `202`; job được chạy khi có chỗ. Cả hai đường dùng chung `JobQueue` và cùng hàm `runAgent`. Chạy thử từ dashboard cũng dùng cơ chế này.

`jobId` là mã theo dõi hàng đợi; `runId` được tạo riêng khi thực thi, dùng cho kết quả, workspace và log. Job đang chờ chưa có `runId` của lượt thực thi.

### 3. Chuẩn bị lượt chạy

`runAgent` nạp và kiểm tra bộ cấu hình hiện tại, kiểm tra quyền chạy extension và khởi động timeout. Sau đó `runWorkspace` tạo thư mục riêng, ghi tệp đính kèm, sao chép nội dung skill và ghi những hook được bật. Cấu hình được nạp khi job bắt đầu thực thi, nên job đang chờ có thể dùng cấu hình vừa lưu trên dashboard.

### 4. Tạo phiên Pi và thực thi

`sessionFactory` tạo settings, lịch sử phiên và kho thông tin xác thực MCP trong bộ nhớ. Resource loader được cấu hình để dùng prompt, skill và hook từ bộ cấu hình của lượt chạy, thay vì tự khám phá các tài nguyên ngoài dự án. Provider/model được nạp qua `ModelRuntime`; nếu có `models.json`, nội dung được ghi vào workspace của lượt chạy.

Tool tích hợp được chọn từ `config.tools`. MCP được đăng ký qua extension với HTTP hoặc stdio và quy tắc whitelist/blacklist. `codemode` được thêm khi bật trong danh sách tool. Hook được nạp từ danh sách `config.extensions`.

Agent nhận nội dung task và danh sách đường dẫn `input/<tên-tệp>`. Pi thực hiện các vòng gọi model và tool cho đến khi có phản hồi hoặc bị dừng.

### 5. Chốt kết quả, hủy và dọn tài nguyên

Nếu không có output schema, hệ thống lấy phần văn bản cuối của assistant. Nếu có schema, extension `submit_result` kiểm tra dữ liệu bằng Ajv; kết quả hợp lệ đầu tiên chốt lượt chạy. Nếu agent kết thúc mà chưa nộp hợp lệ, hệ thống nhắc nộp thêm một lần rồi trả lỗi schema nếu vẫn thiếu.

Timeout, hủy job hoặc client ngắt kết nối `/run` được truyền qua `AbortSignal`. Hệ thống thu thập usage nếu có, đóng phiên và dọn workspace; việc giải phóng tài nguyên có thời gian chờ giới hạn. Một job bị hủy vẫn chiếm chỗ chạy cho đến khi runner thực sự kết thúc.

Nếu bật log, kết quả được ghi xuống đĩa sau xử lý. Lỗi ghi log không thay đổi kết quả đã hoàn tất. API trả kết quả trực tiếp cho `/run`, hoặc lưu outcome vào bản ghi job để client truy vấn.

### 6. Lưu cấu hình từ dashboard

Dashboard gửi một `AgentBundle` gồm `config`, `models` tùy chọn, `prompts`, `skills`, `hooks` tới `PUT /admin/api/agent`. `agentStore` kiểm tra schema, model, tool, tên tài nguyên và quyền extension. Các thao tác store trên cùng đường dẫn được tuần tự hóa trong tiến trình.

Khi lưu, store ghi bộ mới vào thư mục tạm, chuyển bộ cũ sang `.old` rồi thay bộ mới vào vị trí chính; có xử lý rollback và phục hồi từ `.old` nếu thư mục chính bị thiếu. Những phiên đã khởi tạo tiếp tục dùng cấu hình đã nạp của chúng.

## Cấu trúc thư mục và vai trò các file

```text
pi-agent-framework/
├── src/                    # Backend và lớp tích hợp Pi
├── admin/                  # Dashboard quản trị
├── agent/                  # Bộ cấu hình agent đang sử dụng
│   ├── config.json
│   ├── models.json         # Tùy chọn
│   ├── prompts/*.md
│   ├── skills/<name>/SKILL.md
│   └── hooks/<name>.ts     # Tùy chọn
├── test/                   # Bộ kiểm thử tự động
├── test-api/               # Script thử API cục bộ, nếu có
├── runtime/<runId>/         # Sinh ra trong lúc chạy, được dọn sau đó
├── logs/YYYY-MM-DD/         # Sinh ra khi bật log
├── .env.example            # Mẫu biến môi trường
├── .env                    # Cấu hình môi trường cục bộ, ngoài Git
├── .gitignore
├── package.json
├── package-lock.json
├── tsconfig.json
└── README.md
```

Các thư mục `hooks/`, `runtime/`, `logs/` và tệp `models.json` có thể chưa tồn tại. Tên thư mục gốc ở sơ đồ là tên dự án; đường dẫn checkout trên máy có thể khác.

### Backend: src/

| File | Vai trò |
| --- | --- |
| `index.ts` | Entry point: ghép cấu hình, logger, queue, runner, HTTP server; dọn log định kỳ và đóng server |
| `config.ts` | Đọc/kiểm tra biến môi trường, chuẩn hóa đường dẫn và giá trị mặc định |
| `server.ts` | API health, chạy trực tiếp, tạo/xem/hủy job; kiểm tra đầu vào và ánh xạ mã lỗi HTTP |
| `auth.ts` | Kiểm tra Bearer token dùng cho API và quản trị |
| `adminRoutes.ts` | Phục vụ dashboard và API quản trị cấu hình, log, chạy thử |
| `agentStore.ts` | Định nghĩa/kiểm tra AgentBundle, đọc/ghi bộ cấu hình, che khóa model và phục hồi store |
| `jobQueue.ts` | Hàng đợi trong bộ nhớ, giới hạn đồng thời dùng chung, trạng thái job, hủy và TTL |
| `runAgent.ts` | Điều phối vòng đời một lượt chạy: cấu hình, timeout, session, kết quả, usage, cleanup, log |
| `runWorkspace.ts` | Tạo workspace riêng, ghi input/skill/hook được bật và xóa workspace |
| `sessionFactory.ts` | Adapter Pi SDK: model runtime, resource loader, session, MCP, tool và shutdown |
| `model.ts` | Các hàm tạo model/provider, gồm OpenAI, Claude và cấu hình CrewRoute tích hợp |
| `builtinTools.ts` | Danh sách tên tool tích hợp được cấu hình và kiểm tra hợp lệ |
| `outputSchema.ts` | Compile JSON Schema đồng bộ bằng Ajv và đăng ký extension `submit_result` |
| `files.ts` | Kiểm tra tên tệp, encoding UTF-8/base64, trùng tên và giới hạn dung lượng |
| `runLogger.ts` | Ghi/đọc/liệt kê log JSON, che các secret đã biết và dọn theo retention |
| `types.ts` | Kiểu dữ liệu dùng chung cho đầu vào, tệp, outcome, lỗi và usage |

### Dashboard, cấu hình và kiểm thử

| File/nhóm file | Vai trò |
| --- | --- |
| `admin/index.html` | Giao diện, bố cục và CSS của dashboard |
| `admin/app.js` | Gọi admin API, biên tập/lưu cấu hình, chạy thử và hiển thị log |
| `agent/config.json` | Model được chọn, tool, MCP, hook bật, output schema, logging, timeout, concurrency |
| `agent/models.json` | Khai báo provider và model tùy chỉnh |
| `agent/prompts/*.md` | Nội dung ngữ cảnh/hướng dẫn đưa vào phiên agent; bao gồm `AGENTS.md` |
| `agent/skills/<name>/SKILL.md` | Nội dung skill được nạp cho agent |
| `agent/hooks/<name>.ts` | Mã extension Pi; chỉ những tên bật trong `config.extensions` được đưa vào workspace |
| `test/*.test.ts` | Kiểm thử các module tương ứng; gồm queue, store, API/admin, workspace, schema, runner, model, logger và file |
| `test/spike.test.ts` | Kiểm tra cách tích hợp phiên/tool/extension với Pi SDK |
| `test/e2e.test.ts` | Luồng thật qua model CrewRoute, cả `/run` và `/jobs` |
| `package.json` | Tên package, yêu cầu Node.js, dependency và lệnh test/check |
| `package-lock.json` | Khóa cây dependency để cài bằng `npm ci` |
| `tsconfig.json` | TypeScript strict, module và resolution NodeNext |
| `.env.example` | Danh sách biến môi trường mẫu để tạo `.env` |
| `.gitignore` | Quy tắc loại dependency, biến môi trường và artifact khỏi Git |

Các tệp như `AgentTeam.md` nếu có là ghi chú phối hợp phát triển, không tham gia vòng đời HTTP/agent. Script trong `test-api/` là tiện ích cục bộ, không thuộc lệnh `npm test` mặc định.

### Dữ liệu của một lượt chạy

```text
runtime/<runId>/
├── work/
│   └── input/              # Tệp client gửi; work/ là cwd của agent
├── skills/<name>/SKILL.md
├── extensions/<name>.ts    # Hook đang bật, nếu có
├── models.json            # Snapshot model tùy chỉnh, nếu có
└── pi/                    # agentDir riêng của Pi; có thể chứa mcp.log
```

Prompt được đưa từ nội dung bundle vào resource loader, không cần tạo thư mục prompt vật lý trong workspace. Workspace riêng giúp tách dữ liệu giữa các lượt chạy nhưng **không phải sandbox hệ điều hành**. Khi bật tool thực thi lệnh hoặc hook, mã vẫn chạy với quyền của tiến trình server.

Không có cơ sở dữ liệu hoặc hàng đợi bên ngoài trong kiến trúc hiện tại. Cấu hình và log nằm trên filesystem; job nằm trong RAM. Không có cơ chế chia sẻ job giữa nhiều tiến trình server hoặc khôi phục job sau restart.

## Bề mặt API

| Method | Endpoint | Xác thực | Chức năng |
| --- | --- | --- | --- |
| GET | `/health` | Không | Kiểm tra HTTP server hoạt động; không kiểm tra kết nối model/MCP |
| POST | `/run` | API_TOKEN | Chạy ngay và chờ outcome |
| POST | `/jobs` | API_TOKEN | Tạo job, nhận jobId |
| GET | `/jobs/:id` | API_TOKEN | Đọc trạng thái và outcome nếu đã có |
| DELETE | `/jobs/:id` | API_TOKEN | Hủy job chờ/đang chạy |
| GET | `/admin` | Trang công khai; API cần token | Mở dashboard |
| GET | `/admin/api/agent` | ADMIN_TOKEN | Lấy bundle đã che khóa model, danh sách tool và quyền extension |
| PUT | `/admin/api/agent` | ADMIN_TOKEN | Kiểm tra và lưu toàn bộ bundle |
| POST | `/admin/api/try` | ADMIN_TOKEN | Chạy thử task không kèm tệp |
| GET | `/admin/api/logs` | ADMIN_TOKEN | Liệt kê log |
| GET | `/admin/api/logs/:date/:file` | ADMIN_TOKEN | Đọc một log JSON |

## Cài đặt và chạy

Cần **Node.js 22.19.0 trở lên** và npm. Các lệnh bên dưới chạy từ thư mục gốc dự án bằng PowerShell.

```powershell
npm ci
Copy-Item .env.example .env
```

Nếu đã có `.env`, chỉnh tệp hiện tại. Điền tối thiểu các giá trị sau vào `.env`, thay placeholder bằng giá trị của bạn:

```dotenv
API_TOKEN=YOUR_API_TOKEN
ADMIN_TOKEN=YOUR_DIFFERENT_ADMIN_TOKEN
CREWROUTE_API_KEY=YOUR_CREWROUTE_API_KEY
```

`API_TOKEN` và `ADMIN_TOKEN` bắt buộc phải khác nhau. `CREWROUTE_API_KEY` dùng cho model CrewRoute; nếu dùng provider riêng, xem [Cấu hình model](#cấu-hình-model).

Khởi động server:

```powershell
node --env-file=.env --import tsx src/index.ts
```

Mở một cửa sổ PowerShell khác để kiểm tra:

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:8031/health'
```

Kết quả có `status` là `ok`. Mở <http://127.0.0.1:8031/admin> để cấu hình.

Nếu chưa sử dụng MCP, đặt ô MCP trên dashboard thành `{"mcpServers":{}}` để không kết nối tới endpoint mẫu trong cấu hình hiện tại.

## Dashboard và cấu hình agent

Nhập giá trị `ADMIN_TOKEN` để tải và lưu cấu hình. Dashboard cho phép chỉnh prompt, skill, tool tích hợp, MCP, hook, model, output schema, log và chạy thử agent.

Cấu hình nằm trong thư mục `agent/`, hoặc thư mục được chỉ định bởi `AGENT_DIR`:

| Thành phần | Vị trí |
| --- | --- |
| Cấu hình chính | `config.json` |
| Provider và model tùy chỉnh | `models.json` |
| Prompt của agent | `prompts/` |
| Skill | `skills/` |
| Hook mở rộng | `hooks/` |

Thay đổi đã lưu áp dụng cho lượt chạy tiếp theo. Với biến môi trường trong `.env`, khởi động lại server để áp dụng.

Các ô MCP và Output schema nhận JSON riêng của từng phần. Ví dụ, ô MCP nhận object có `mcpServers`, không bọc thêm khóa `mcp`. Khi chỉnh trực tiếp `config.json`, đặt object đó dưới khóa `mcp`, còn schema dưới khóa `outputSchema`.

## Cấu hình model

Khi không có `models.json` và dùng provider CrewRoute, ứng dụng dùng cấu hình CrewRoute tích hợp. Model có thể được chọn trong `config.model` theo dạng `provider/model-id`; cấu hình hiện tại chọn `crewroute/sonnet`.

Để thêm provider, tạo `agent/models.json`, hoặc dán/tải JSON trong mục Model trên dashboard:

```json
{
  "providers": {
    "my-provider": {
      "baseUrl": "https://api.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MY_MODEL_API_KEY",
      "models": [
        {
          "id": "my-model",
          "name": "My Model",
          "contextWindow": 64000,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

Thay URL, API và thông số model theo provider thực tế. Thêm `MY_MODEL_API_KEY` vào môi trường server hoặc `.env`, rồi chọn `my-provider/my-model` trên dashboard. Nếu chỉnh tệp, đặt `"model": "my-provider/my-model"` trong `config.json`.

Schema đầy đủ của Pi nằm tại `node_modules/@earendil-works/pi-coding-agent/schemas/models.schema.json` sau khi cài dependency.

Giá trị `apiKey` viết trực tiếp được lưu nguyên văn trên đĩa. Dashboard và `GET /admin/api/agent` che khóa bằng `***`; lưu lại `***` giữ khóa cũ của provider tương ứng. Ưu tiên tham chiếu biến môi trường như ví dụ và giữ tệp chứa khóa thật ngoài Git.

## Cấu hình MCP

Dán một trong các mẫu sau vào ô **MCP (JSON)** trên dashboard. Tên `my-server` do bạn tự đặt; có thể khai báo nhiều server trong `mcpServers`.

### Server HTTP/HTTPS

```json
{
  "mcpServers": {
    "my-server": {
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

Thay `url` bằng endpoint MCP thực tế, không phải địa chỉ trang chủ của dịch vụ. `localhost` là máy hoặc container đang chạy pi-agent-framework.

Nếu server yêu cầu Bearer token:

```json
{
  "mcpServers": {
    "my-server": {
      "url": "https://your-domain.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_TOKEN"
      }
    }
  }
}
```

### Server local qua stdio

Ứng dụng khởi chạy MCP server bằng lệnh và giao tiếp qua stdin/stdout:

```json
{
  "mcpServers": {
    "my-local-server": {
      "command": "node",
      "args": ["D:/path/to/mcp-server.js"],
      "env": {
        "API_KEY": "YOUR_MCP_API_KEY"
      }
    }
  }
}
```

Đặt `ALLOW_EXTENSION_CODE=1` trong `.env` rồi khởi động lại pi-agent-framework trước khi lưu cấu hình stdio. Thay đường dẫn bằng tệp server thực tế; lệnh phải chạy được trong môi trường của tiến trình pi-agent-framework. Trên Windows, dùng `/` như ví dụ hoặc escape dấu gạch chéo ngược thành `\\` trong chuỗi JSON.

Mỗi server phải khai báo **đúng một trong hai** `url` hoặc `command`. HTTP chỉ chấp nhận giao thức `http:` và `https:`. Để tắt toàn bộ MCP:

```json
{
  "mcpServers": {}
}
```

## Whitelist và blacklist tool

Giới hạn tool cho từng MCP server bằng tên tool mà server cung cấp:

```json
{
  "mcpServers": {
    "my-server": {
      "url": "http://localhost:3000/mcp",
      "whitelistTools": ["search", "get_document"],
      "blacklistTools": ["delete_document"]
    }
  }
}
```

- `whitelistTools` có phần tử: chỉ mở các tool được liệt kê.
- Bỏ `whitelistTools` hoặc đặt `[]`: mở các tool mặc định, trừ tool bị blacklist.
- `blacklistTools`: ẩn các tool được liệt kê. Nếu một tool nằm trong cả hai danh sách, blacklist thắng.
- Tên phải khớp chính xác tên tool MCP server cung cấp. Các tên trong ví dụ cần thay theo server của bạn.

`whitelistTools` chỉ áp dụng cho server tương ứng. Tool tích hợp được bật/tắt riêng trong mục Tool của dashboard hoặc mảng `tools` của `config.json`. Các tên tích hợp hỗ trợ gồm `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `powershell`, `codemode`.

## Output schema

Ô **Output schema** yêu cầu **JSON Schema mô tả cấu trúc kết quả**, không phải JSON kết quả mẫu. Ví dụ, yêu cầu agent trả nghề nghiệp dưới dạng chuỗi:

```json
{
  "type": "object",
  "properties": {
    "career": {
      "type": "string"
    }
  },
  "required": ["career"],
  "additionalProperties": false
}
```

`required` bắt buộc có trường `career`; `additionalProperties: false` không cho thêm trường ngoài khai báo. Kết quả hợp lệ tương ứng:

```json
{
  "career": "lập trình viên"
}
```

Nếu nhập JSON kết quả mẫu vào ô schema, lưu có thể thất bại với lỗi `config.outputSchema is not a compilable synchronous JSON Schema`, vì `career` không phải keyword của JSON Schema. Ứng dụng cũng không hỗ trợ schema bất đồng bộ (`$async: true`).

Khi có schema, agent nộp kết quả qua tool `submit_result`. Nếu chưa có kết quả hợp lệ, agent được nhắc thử lại một lần; nếu vẫn thất bại, `/run` trả HTTP `422`. Xóa nội dung ô Output schema để không ràng buộc đầu ra theo schema.

## Gọi API bằng PowerShell

Mở PowerShell riêng và chuẩn bị token trùng với `API_TOKEN` trong `.env`. Cửa sổ này không tự đọc `.env`:

```powershell
$baseUrl = 'http://127.0.0.1:8031'
$headers = @{ Authorization = 'Bearer YOUR_API_TOKEN' }
```

### Chạy trực tiếp và gửi tệp

```powershell
$body = @{
    task = 'Tóm tắt tệp input/meeting.txt trong một câu.'
    files = @(
        @{
            name = 'meeting.txt'
            content = 'Buổi họp chuyển sang sáng thứ Sáu.'
        }
    )
} | ConvertTo-Json -Depth 10

$result = Invoke-RestMethod -Uri "$baseUrl/run" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
$result | ConvertTo-Json -Depth 20
```

`task` là chuỗi không rỗng; `files` là tùy chọn. Phản hồi thành công có `runId`, `status: "done"`, `result` và `durationMs`. Khi có output schema, `result` là JSON theo schema; nếu không, kết quả là văn bản.

Phản hồi có thể kèm `usage` với `inputTokens` (bao gồm token cache), `outputTokens` và `cost` nếu Pi ghi nhận, kể cả khi chạy lỗi hoặc quá thời gian.

Tệp gửi lên được đặt trong `input/` của thư mục làm việc riêng:

- Tối đa 10 tệp, tổng dung lượng sau giải mã tối đa 20 MiB.
- `content` mặc định là UTF-8; dùng `encoding: "base64"` với dữ liệu nhị phân.
- Tên dài 1–100 ký tự, chỉ gồm chữ ASCII, số, `.`, `_`, `-`; không bắt đầu hoặc kết thúc bằng dấu chấm, không dùng tên thiết bị dành riêng của Windows.
- Không chứa đường dẫn và không trùng tên, kể cả chỉ khác hoa thường.

Ví dụ tạo phần tử `files` từ tệp nhị phân cục bộ:

```powershell
$file = @{
    name = 'document.pdf'
    encoding = 'base64'
    content = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes('D:/data/document.pdf'))
}
```

Đặt `$file` vào `files = @($file)` khi tạo body. Khả năng xử lý nội dung nhị phân phụ thuộc model và tool đã cấu hình.

### Tạo, theo dõi và hủy job

```powershell
$body = @{ task = 'Liệt kê ba bước chuẩn bị cho buổi nghiệm thu.' } | ConvertTo-Json
$job = Invoke-RestMethod -Uri "$baseUrl/jobs" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
$jobId = $job.jobId

Invoke-RestMethod -Uri "$baseUrl/jobs/$jobId" -Headers $headers

# Chỉ hủy khi còn chờ hoặc đang chạy.
Invoke-RestMethod -Uri "$baseUrl/jobs/$jobId" -Method Delete -Headers $headers
```

Tạo job thành công trả HTTP `202`. Truy vấn trạng thái nhiều lần cho đến khi job kết thúc. Các trạng thái là `queued`, `running`, `done`, `error`, `cancelled`; trạng thái `done` có `result`.

| HTTP | Ý nghĩa |
| --- | --- |
| `400` | Body, tệp hoặc cấu hình gửi lên không hợp lệ |
| `401` | Token thiếu hoặc sai |
| `404` | Không tìm thấy job |
| `408` | `/run` quá thời gian hoặc bị hủy |
| `409` | Hủy job đã hoàn tất |
| `413` | Body HTTP vượt giới hạn tiếp nhận |
| `422` | `/run` chưa có kết quả đúng schema sau lần thử lại |
| `429` | `/run` hết chỗ chạy hoặc hàng đợi job đầy |
| `500` | Lỗi thực thi nội bộ |

Job chạy lỗi được thể hiện qua `status` và `error` khi truy vấn; yêu cầu truy vấn thành công không có nghĩa nhiệm vụ đã thành công.

## Hàng đợi và số tác vụ chạy song song

`maxConcurrentRuns` trong `agent/config.json` giới hạn số lượt chạy agent đồng thời trong một tiến trình server; giá trị mặc định là **2**. Đây là số tác vụ có thể chạy cùng lúc, không phải số thread CPU. `/run`, `/jobs` và chức năng chạy thử trên dashboard (`/admin/api/try`) dùng chung giới hạn này.

| Cách gửi tác vụ | Khi còn chỗ chạy | Khi hết chỗ chạy |
| --- | --- | --- |
| `POST /run` | Chạy ngay, giữ kết nối chờ kết quả | Trả HTTP `429`, không vào hàng đợi |
| `POST /jobs` | Chạy ngay, trả HTTP `202` kèm `jobId` | Vào hàng đợi và trả `202`; trả `429` nếu hàng đợi đầy |
| Chạy thử trên dashboard | Chạy ngay, chờ kết quả | Trả HTTP `429`, không vào hàng đợi |

Job chờ được lấy ra theo thứ tự gửi vào (FIFO): job vào trước được chạy trước khi có chỗ trống. `MAX_QUEUE_LENGTH` trong `.env` mặc định là **100**, chỉ tính job **đang chờ**, không tính tác vụ đang chạy. Đặt giá trị này bằng `0` để chỉ nhận job khi còn chỗ chạy ngay.

Ví dụ, khi `maxConcurrentRuns = 2`, không có tác vụ nào đang chạy và bạn gửi 5 job trước khi job đầu tiên hoàn tất:

```text
Đang chạy:  job 1, job 2
Đang chờ:  job 3 → job 4 → job 5
```

Khi một lượt chạy hoàn tất, job 3 được chạy tiếp; số lượt chạy đồng thời vẫn không vượt quá 2. Các yêu cầu `/run` và lượt chạy thử trên dashboard cũng chiếm chỗ trong giới hạn này.

Để thay đổi số tác vụ chạy song song, chỉnh `maxConcurrentRuns` thành số nguyên dương trong cấu hình agent qua dashboard hoặc trực tiếp trong `agent/config.json` (thuộc `AGENT_DIR` nếu bạn đổi thư mục cấu hình). Server đọc lại giới hạn khi điều phối, không cần khởi động lại. Nếu giảm giới hạn xuống dưới số tác vụ đang chạy, các lượt hiện tại tiếp tục; job chờ chỉ được chạy thêm khi số lượt đang chạy thấp hơn giới hạn mới. Thay đổi `MAX_QUEUE_LENGTH` trong `.env` cần khởi động lại server.

Hàng đợi và trạng thái job nằm trong RAM, mất khi server khởi động lại và không được chia sẻ giữa các tiến trình server. `JOB_TTL_MS` mặc định là **3600000** (1 giờ), tính từ khi job kết thúc để dọn trạng thái; đây không phải thời gian chờ tối đa trong hàng đợi.

## Vận hành và biến môi trường

| Biến | Mặc định hoặc mục đích |
| --- | --- |
| `HOST` | `127.0.0.1` |
| `PORT` | `8031` |
| `API_TOKEN` | Bắt buộc cho `/run` và `/jobs` |
| `ADMIN_TOKEN` | Bắt buộc cho `/admin/api/*`, phải khác `API_TOKEN` |
| `AGENT_DIR` | `agent`, nơi lưu cấu hình |
| `RUNTIME_DIR` | `runtime`, nơi tạo thư mục tạm của lượt chạy |
| `LOG_DIR` | `logs`, nơi lưu log khi bật |
| `ALLOW_EXTENSION_CODE` | `0`; đặt đúng `1` để cho phép hook TypeScript và MCP stdio |
| `JOB_TTL_MS` | `3600000` (1 giờ), thời gian giữ trạng thái job đã kết thúc |
| `MAX_QUEUE_LENGTH` | `100`, số job chờ tối đa |
| `CREWROUTE_API_KEY` | Khóa API dùng cho CrewRoute |
| `CREWROUTE_BASE_URL` | `https://crewroute.aibachkhoa.com/v1` |

Trong `config.json`, `timeoutMs` mặc định là `120000` (2 phút). Xem [Hàng đợi và số tác vụ chạy song song](#hàng-đợi-và-số-tác-vụ-chạy-song-song) để cấu hình giới hạn đồng thời và số job chờ.

Log mặc định tắt (`logging.enabled: false`); khi bật, `logging.retentionDays` mặc định là 14 ngày. Log có nội dung nhiệm vụ, tên và kích thước tệp, kết quả hoặc lỗi và usage nếu có. Dashboard cho phép xem log.

`bash`, `write`, `edit` tắt trong cấu hình mặc định. Các tool, bao gồm `powershell` khi bật, có quyền của tiến trình server; thư mục tạm chỉ là thư mục làm việc. Chỉ bật tool thực thi lệnh và ghi tệp khi người gửi nhiệm vụ và môi trường thực thi đáng tin cậy.

Hook `.ts` chạy mã trong tiến trình server. Khi `ALLOW_EXTENSION_CODE=0`, chỉ cho phép MCP HTTP/HTTPS; hook, MCP stdio và tham chiếu lệnh lấy thông tin xác thực bị chặn.

## Xử lý lỗi thường gặp

| Hiện tượng | Cách kiểm tra |
| --- | --- |
| `API_TOKEN is required` hoặc `ADMIN_TOKEN is required` | Điền `.env` và chạy bằng lệnh có `--env-file=.env` |
| `API_TOKEN and ADMIN_TOKEN must be different` | Đặt hai token khác nhau, rồi khởi động lại |
| API trả `401` | Dùng `API_TOKEN` cho `/run`, `/jobs`; dùng `ADMIN_TOKEN` cho dashboard/admin API |
| Lưu cấu hình thất bại với `outputSchema` | Nhập JSON Schema thay cho JSON kết quả mẫu; xem mẫu ở trên |
| `MCP stdio requires ALLOW_EXTENSION_CODE=1` | Bật biến môi trường và khởi động lại server |
| MCP không kết nối hoặc không thấy tool | Kiểm tra endpoint/lệnh, token, server đã chạy và tên trong whitelist/blacklist |
| `/run` trả `422` | Kiểm tra schema và hướng dẫn prompt để agent nộp đủ trường qua `submit_result` |
| `/run` trả `408` | Kiểm tra thời gian gọi model/tool và `timeoutMs` |
| API trả `429` | Chờ lượt đang chạy hoàn tất, kiểm tra giới hạn đồng thời và hàng đợi |
| Job cũ trả `404` | Job có thể đã hết TTL hoặc server đã khởi động lại |

## Kiểm thử

```powershell
npm test
npm run check
```

`npm run check` kiểm tra kiểu TypeScript. Test đầu cuối gọi model thật chỉ chạy khi tiến trình kiểm thử có `CREWROUTE_API_KEY`. Nếu khóa chỉ nằm trong `.env`, chạy riêng bằng:

```powershell
node --env-file=.env --import tsx --test test/e2e.test.ts
```

Test đầu cuối có thể phát sinh chi phí gọi model.

## Ảnh dashboard

<img width="1891" height="922" alt="image" src="https://github.com/user-attachments/assets/00791520-be9d-47e1-b823-7d235e29e245" />
