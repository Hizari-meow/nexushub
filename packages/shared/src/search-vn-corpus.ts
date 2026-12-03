/**
 * Bộ 24 truy vấn tiếng Việt ĐỘC LẬP NGOÀI CORPUS MẪU (viết tách rời hoàn toàn khỏi bộ sinh SPIKE-03B),
 * mô phỏng câu chữ đời thực của nhân viên văn phòng/kỹ sư (pha thuật ngữ Anh-Việt, mã lỗi, viết hoa/thường,
 * không dấu, chữ đ/Đ, lỗi gõ trên từ ngắn 3-4 ký tự và lỗi bộ gõ Telex).
 *
 * Mục tiêu kép:
 * 1) Kiểm định thực tế trên SearchService sản phẩm GĐ5 (cùng 56 câu nền = 80 truy vấn tổng cộng).
 * 2) Không che giấu hạn chế: bao gồm cả các ca khó (từ viết tắt "ko"/"dc", lỗi gõ ở từ <= 4 ký tự, lỗi Telex)
 *    để đo và báo cáo trung thực các trường hợp Meilisearch mặc định KHÔNG khớp ("báo cáo case sai").
 */
export interface IndependentVnCorpusDoc {
  key: string;
  kind: "MESSAGE" | "WIKI_PAGE" | "DOC";
  title: string;
  content: string;
}

export interface IndependentVnQueryCase {
  id: string;
  group: "unaccented_real" | "d_stroke_real" | "typo_real" | "colloquial_edge";
  query: string;
  expectedDocKey: string;
  note: string;
}

export const INDEPENDENT_VN_CORPUS_DOCS: IndependentVnCorpusDoc[] = [
  {
    key: "real-msg-01",
    kind: "MESSAGE",
    title: "general",
    content:
      "Chiều nay 15h30 cả nhóm họp chốt thiết kế luồng thanh toán học phí qua cổng thẻ nội địa tại phòng họp tầng 4 nhé.",
  },
  {
    key: "real-msg-02",
    kind: "MESSAGE",
    title: "incident-ops",
    content:
      "Khẩn: cụm cơ sở dữ liệu đọc phụ vừa báo đầy ổ đĩa phân vùng nhật ký giao dịch, anh em trực ca xử lý dọn dẹp ngay.",
  },
  {
    key: "real-msg-03",
    kind: "MESSAGE",
    title: "frontend-dev",
    content:
      "Mình vừa sửa xong lỗi nhấp nháy thanh cuộn trên trình duyệt Safari khi mở hộp thoại xem trước ảnh đính kèm.",
  },
  {
    key: "real-msg-04",
    kind: "MESSAGE",
    title: "hr-announcements",
    content:
      "Thông báo lịch khám sức khỏe tổng quát định kỳ đợt hai cho toàn thể cán bộ nhân viên văn phòng Hà Nội và Đà Nẵng.",
  },
  {
    key: "real-msg-05",
    kind: "MESSAGE",
    title: "backend-dev",
    content:
      "Đừng quên xoay vòng khóa bí mật ký chứng thực phiên làm việc trên môi trường thử nghiệm trước thứ sáu tuần này.",
  },
  {
    key: "real-msg-06",
    kind: "MESSAGE",
    title: "qa-release",
    content:
      "Bản dựng ứng dụng di động chiều qua không gửi được thông báo đẩy trên máy Android 14 khi bật tiết kiệm pin.",
  },
  {
    key: "real-wiki-01",
    kind: "WIKI_PAGE",
    title: "Sổ tay trực vận hành xử lý nghẽn kết nối Redis",
    content:
      "Khi độ trễ bộ nhớ đệm tăng đột biến quá năm mươi mili giây, kiểm tra ngay các lệnh quét khóa diện rộng và giới hạn bộ nhớ tối đa.",
  },
  {
    key: "real-wiki-02",
    kind: "WIKI_PAGE",
    title: "Quy trình hoàn ứng chi phí mua tên miền và chứng chỉ số",
    content:
      "Nhân sự đính kèm tờ khai đề nghị hoàn ứng cùng biên lai thu tiền hợp lệ gửi trưởng bộ phận phê duyệt trước ngày hai mươi hàng tháng.",
  },
  {
    key: "real-wiki-03",
    kind: "WIKI_PAGE",
    title: "Hướng dẫn thiết lập môi trường máy trạm cho lập trình viên mới",
    content:
      "Cài đặt trình quản lý gói, khởi chạy bộ dịch vụ nền bằng Docker và nạp dữ liệu mẫu ban đầu chỉ với ba câu lệnh chuẩn.",
  },
  {
    key: "real-wiki-04",
    kind: "WIKI_PAGE",
    title: "Tiêu chuẩn đặt mức độ nghiêm trọng sự cố sản xuất (SEV-1 đến SEV-4)",
    content:
      "Sự cố gây gián đoạn toàn bộ luồng đăng nhập hoặc làm sai lệch dữ liệu khách hàng được phân loại mức một và phải triệu tập cầu truyền hình ngay.",
  },
  {
    key: "real-doc-01",
    kind: "DOC",
    title: "Biên bản nghiệm thu giai đoạn chuyển đổi tổng đài chăm sóc khách hàng",
    content:
      "Hai bên thống nhất nghiệm thu hệ thống định tuyến cuộc gọi tự động và ghi âm lưu trữ chín mươi ngày không phát sinh lỗi nghiêm trọng.",
  },
  {
    key: "real-doc-02",
    kind: "DOC",
    title: "Đề cương đánh giá bảo mật xâm nhập định kỳ nửa cuối năm",
    content:
      "Đơn vị kiểm toán độc lập sẽ kiểm thử khả năng leo thang đặc quyền chéo không gian làm việc và tấn công chèn mã độc qua trình soạn thảo.",
  },
];

export const INDEPENDENT_VN_QUERY_CASES: IndependentVnQueryCase[] = [
  // 1. Không dấu đời thực (6 câu)
  {
    id: "IND-01",
    group: "unaccented_real",
    query: "luong thanh toan hoc phi cong the noi dia",
    expectedDocKey: "real-msg-01",
    note: "Câu chat tự nhiên gõ hoàn toàn không dấu",
  },
  {
    id: "IND-02",
    group: "unaccented_real",
    query: "nhap nhay thanh cuon safari",
    expectedDocKey: "real-msg-03",
    note: "Pha từ tiếng Việt không dấu + tên riêng tiếng Anh Safari",
  },
  {
    id: "IND-03",
    group: "unaccented_real",
    query: "kham suc khoe tong quat ha noi",
    expectedDocKey: "real-msg-04",
    note: "Thông báo nhân sự không dấu + địa danh",
  },
  {
    id: "IND-04",
    group: "unaccented_real",
    query: "hoan ung chi phi mua ten mien",
    expectedDocKey: "real-wiki-02",
    note: "Thuật ngữ kế toán - hành chính không dấu",
  },
  {
    id: "IND-05",
    group: "unaccented_real",
    query: "moi truong may tram lap trinh vien moi",
    expectedDocKey: "real-wiki-03",
    note: "Tài liệu onboarding kỹ sư mới không dấu",
  },
  {
    id: "IND-06",
    group: "unaccented_real",
    query: "nghiem thu chuyen doi tong dai",
    expectedDocKey: "real-doc-01",
    note: "Từ ghép hành chính nghiệm thu chuyển đổi tổng đài",
  },

  // 2. Chữ đ/Đ đời thực (6 câu)
  {
    id: "IND-07",
    group: "d_stroke_real",
    query: "day o dia phan vung nhat ky",
    expectedDocKey: "real-msg-02",
    note: "Hai chữ đ ('đầy ổ đĩa') gõ bằng d thường",
  },
  {
    id: "IND-08",
    group: "d_stroke_real",
    query: "van phong Da Nang dot hai",
    expectedDocKey: "real-msg-04",
    note: "Chữ Đ hoa địa danh 'Đà Nẵng' + 'đợt hai'",
  },
  {
    id: "IND-09",
    group: "d_stroke_real",
    query: "ung dung di dong thong bao day android",
    expectedDocKey: "real-msg-06",
    note: "Ba chữ đ ('dụng di động', 'đẩy')",
  },
  {
    id: "IND-10",
    group: "d_stroke_real",
    query: "do tre tang dot bien qua nam muoi",
    expectedDocKey: "real-wiki-01",
    note: "Hai chữ đ ('độ trễ', 'đột biến')",
  },
  {
    id: "IND-11",
    group: "d_stroke_real",
    query: "dinh tuyen cuoc goi tu dong",
    expectedDocKey: "real-doc-01",
    note: "Hai chữ đ ('định tuyến', 'động')",
  },
  {
    id: "IND-12",
    group: "d_stroke_real",
    query: "de cuong danh gia bao mat xam nhap",
    expectedDocKey: "real-doc-02",
    note: "Hai chữ Đ/đ đầu câu ('Đề cương đánh giá')",
  },

  // 3. Lỗi chính tả thực tế (6 câu — gồm cả từ dài và từ trung bình)
  {
    id: "IND-13",
    group: "typo_real",
    query: "xoay vong khoa bi mat chugn thuc",
    expectedDocKey: "real-msg-05",
    note: "Đảo chữ 'chugn' -> 'chứng' (5 ký tự)",
  },
  {
    id: "IND-14",
    group: "typo_real",
    query: "so tay xu ly nghen ket noi redsi",
    expectedDocKey: "real-wiki-01",
    note: "Đảo chữ tên công nghệ 'redsi' -> 'Redis' (5 ký tự)",
  },
  {
    id: "IND-15",
    group: "typo_real",
    query: "tieu chuan muc do nghiem trogn SEV-1",
    expectedDocKey: "real-wiki-04",
    note: "Đảo chữ 'trogn' -> 'trọng' + mã SEV-1",
  },
  {
    id: "IND-16",
    group: "typo_real",
    query: "leo thagn dac quyen cheo khong gian",
    expectedDocKey: "real-doc-02",
    note: "Đảo chữ 'thagn' -> 'thang' (5 ký tự)",
  },
  {
    id: "IND-17",
    group: "typo_real",
    query: "tiet kiem pin andriod 14",
    expectedDocKey: "real-msg-06",
    note: "Đảo nguyên âm 'andriod' -> 'Android' (7 ký tự)",
  },
  {
    id: "IND-18",
    group: "typo_real",
    query: "cai dat trinh quan ly goi dokcer",
    expectedDocKey: "real-wiki-03",
    note: "Đảo phụ âm 'dokcer' -> 'Docker' (6 ký tự)",
  },

  // 4. Ca biên khó / ngôn ngữ chat viết tắt & lỗi gõ từ ngắn <= 4 ký tự (6 câu để kiểm tra giới hạn thật)
  {
    id: "IND-19",
    group: "colloquial_edge",
    query: "chốt thiết kế luồng thanh toán tầng 4",
    expectedDocKey: "real-msg-01",
    note: "Có dấu đầy đủ kèm chữ số 'tầng 4'",
  },
  {
    id: "IND-20",
    group: "colloquial_edge",
    query: "gián đoạn đăng nhập SEV-1",
    expectedDocKey: "real-wiki-04",
    note: "Cụm ngắn pha ký hiệu gạch nối SEV-1",
  },
  {
    id: "IND-21",
    group: "colloquial_edge",
    query: "xem truoc anh dinh kem",
    expectedDocKey: "real-msg-03",
    note: "Cụm ngắn 5 âm tiết phổ biến",
  },
  {
    id: "IND-22",
    group: "colloquial_edge",
    query: "ko gui dc thong bao android",
    expectedDocKey: "real-msg-06",
    note: "CA KHÓ (viết tắt chat 'ko', 'dc' thay cho 'không', 'được' — không có từ điển đồng nghĩa viết tắt)",
  },
  {
    id: "IND-23",
    group: "colloquial_edge",
    query: "dya o dia nhat ky",
    expectedDocKey: "real-msg-02",
    note: "CA KHÓ (lỗi đảo chữ trên âm tiết cực ngắn 3 ký tự 'dya' -> 'đầy', nhỏ hơn ngưỡng 5 ký tự typo mặc định)",
  },
  {
    id: "IND-24",
    group: "colloquial_edge",
    query: "hoanf uwng chi phi ten mien",
    expectedDocKey: "real-wiki-02",
    note: "CA KHÓ (lỗi kẹt bộ gõ Telex thô 'hoanf uwng' cho 'hoàn ứng')",
  },
];
