# Đấu trường Dịch thuật Truyện chữ Trung – Việt

Nền tảng đánh giá mù đôi (Blind A/B Arena) mã nguồn mở cho dịch thuật tiểu thuyết mạng tiếng Trung sang tiếng Việt (`zh` → `vi`), chạy trên Cloudflare Workers, D1 và Static Assets.

- **Bộ dữ liệu công khai**: [CjangCjengh/webnovel-vi-translation-arena](https://huggingface.co/datasets/CjangCjengh/webnovel-vi-translation-arena)
- **Dự án chị em (Nhật → Trung)**: [CjangCjengh/lightnovel-translation-arena](https://github.com/CjangCjengh/lightnovel-translation-arena)

## Tính năng chính

- **Chấm mù A/B theo từng câu & tự cộng tổng**: Chọn trực tiếp Bản A hoặc Bản B ngay dưới từng cặp câu so sánh; hệ thống tự động đếm tổng số câu A / B để phân định thắng thua, không bắt người dùng tự đếm tay.
- **Không áp đặt bảng tên riêng**: Các mô hình tự xử lý âm Hán-Việt, tên phương Tây/ngoại lai, thuật ngữ và đại từ xưng hô (`xưng hô`) theo thể loại và ngữ cảnh đoạn trích.
- **Xếp hạng Bradley-Terry**: Ước lượng hợp lý cực đại Davidson-Bradley-Terry có xét kết quả hòa, kèm khoảng tin cậy Bootstrap 95% và ma trận đối đầu trực tiếp.
- **Lọc theo truyện & đề cử trực tiếp**: Cho phép chọn riêng những tác phẩm hoặc mô hình muốn test, đề cử truyện mới chỉ bằng tên hoặc liên kết, hoặc tự ứng cử bản dịch cá nhân (`.txt` / `.epub` tách văn bản thuần ngay trên trình duyệt).
- **API mở cho AI Agent**: Người dùng có thể đăng ký token để cho AI Agent riêng tự tải bộ đề và gửi bản dịch lên hàng đợi duyệt.
- **Đồng bộ tự động**: Toàn bộ đoạn trích, bản dịch, phiếu chấm và bảng xếp hạng được đồng bộ định kỳ lên Hugging Face Datasets.

## Cấu trúc thư mục

```text
├── migrations/0001_init.sql     # Lược đồ cơ sở dữ liệu Cloudflare D1
├── public/                      # Giao diện tĩnh (HTML / CSS / JS thuần)
├── scripts/
│   └── build_d1_seed.py         # Tập lệnh tạo dữ liệu khởi tạo D1 (seed.sql)
├── src/
│   ├── index.ts                 # Bộ định tuyến Worker API & Cron đồng bộ
│   ├── rating.ts                # Thuật toán xếp hạng Davidson-Bradley-Terry & Bootstrap CI
│   ├── sampling.ts              # Thuật toán ghép cặp chấm mù giàu thông tin
│   ├── agent_api.ts             # Giao thức HTTP API cho AI Agent bên ngoài
│   ├── contributions.ts         # Tiếp nhận & kiểm tra bản dịch cá nhân tự ứng cử
│   ├── text_utils.ts            # Chuẩn hóa NFC tiếng Việt & kiểm tra chất lượng tự động
│   └── hf_sync.ts               # Đồng bộ tự động lên Hugging Face Dataset
└── wrangler.example.jsonc       # Mẫu cấu hình Cloudflare Workers
```

## Triển khai cục bộ & lên Cloudflare

1. Cài đặt phụ thuộc:

```bash
npm install
cp wrangler.example.jsonc wrangler.jsonc
cp .dev.vars.example .dev.vars
```

2. Tạo cơ sở dữ liệu D1 và điền `database_id` vào `wrangler.jsonc`:

```bash
npx wrangler d1 create webnovel-vi-arena-db
npx wrangler d1 execute webnovel-vi-arena-db --local --file=./migrations/0001_init.sql
```

3. Chạy thử tại máy cục bộ:

```bash
npm run dev
```

4. Khởi tạo bảng từ xa, cấu hình khóa bí mật và triển khai:

```bash
npx wrangler d1 execute webnovel-vi-arena-db --remote --file=./migrations/0001_init.sql
npx wrangler secret put HF_TOKEN
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

## Giấy phép

Mã nguồn phát hành theo giấy phép [MIT](./LICENSE).
