export type VnQueryCategory =
  | "unaccented"
  | "d_stroke"
  | "typo_tolerance"
  | "compound_words";

export interface LabeledVnQuery {
  id: string;
  category: VnQueryCategory;
  query: string;
  targetDocId: string;
  targetKind: "MESSAGE" | "WIKI_PAGE" | "DOC";
  targetTitle: string;
  targetContent: string;
  description: string;
}

/**
 * 56 truy vấn tiếng Việt có đáp án mong đợi (14 truy vấn × 4 nhóm),
 * khoá cứng TRƯỚC khi chạy SPIKE-03B.
 * Mỗi targetDoc được đặt giữa 50.000 tài liệu nhiễu tiếng Việt cùng miền doanh nghiệp.
 */
export const LABELED_VN_QUERIES: LabeledVnQuery[] = [
  // =========================================================================
  // NHÓM 1: TIẾNG VIỆT KHÔNG DẤU (unaccented — 14 truy vấn, thuần dấu nguyên âm)
  // =========================================================================
  {
    id: "U01",
    category: "unaccented",
    query: "bao cao tai chinh quy ba",
    targetDocId: "00000000-0000-4000-9100-000000000001",
    targetKind: "DOC",
    targetTitle: "Báo cáo tài chính quý ba năm tài khóa",
    targetContent:
      "Tổng hợp doanh thu thuần, chi phí vận hành hạ tầng và biên lợi nhuận ròng trong báo cáo tài chính quý ba của khối sản phẩm số.",
    description: "Cụm danh từ không dấu 6 âm tiết (á, à, í, ú)",
  },
  {
    id: "U02",
    category: "unaccented",
    query: "quy trinh phe duyet nghi phep",
    targetDocId: "00000000-0000-4000-9100-000000000002",
    targetKind: "WIKI_PAGE",
    targetTitle: "Quy trình phê duyệt nghỉ phép trực tuyến",
    targetContent:
      "Nhân sự gửi yêu cầu trước ba ngày làm việc trên cổng nội bộ theo quy trình phê duyệt nghỉ phép trực tuyến của khối vận hành.",
    description: "Không dấu với ê, ệ, ỉ, é",
  },
  {
    id: "U03",
    category: "unaccented",
    query: "huong dan khoi phuc sao luu",
    targetDocId: "00000000-0000-4000-9100-000000000003",
    targetKind: "WIKI_PAGE",
    targetTitle: "Hướng dẫn khôi phục sao lưu cơ sở dữ liệu",
    targetContent:
      "Các bước kiểm tra mã băm tệp nén và thực hành hướng dẫn khôi phục sao lưu trên máy chủ thử nghiệm cô lập hàng tháng.",
    description: "Không dấu với ướ, ẫ, ô, ụ, ư",
  },
  {
    id: "U04",
    category: "unaccented",
    query: "chinh sach bao mat thong tin",
    targetDocId: "00000000-0000-4000-9100-000000000004",
    targetKind: "WIKI_PAGE",
    targetTitle: "Chính sách bảo mật thông tin nội bộ",
    targetContent:
      "Mọi nhân viên mới bắt buộc hoàn thành bài kiểm tra về chính sách bảo mật thông tin nội bộ và phân loại mức độ nhạy cảm tài liệu.",
    description: "Không dấu với í, á, ả, ậ, ô",
  },
  {
    id: "U05",
    category: "unaccented",
    query: "ke hoach tuyen dung ky su",
    targetDocId: "00000000-0000-4000-9100-000000000005",
    targetKind: "DOC",
    targetTitle: "Kế hoạch tuyển dụng kỹ sư phần mềm",
    targetContent:
      "Phê duyệt chỉ tiêu nhân sự sáu tháng cuối năm trong kế hoạch tuyển dụng kỹ sư phần mềm chuyên sâu mảng phân tán.",
    description: "Không dấu với ế, ạ, ể, ụ, ỹ, ư",
  },
  {
    id: "U06",
    category: "unaccented",
    query: "bien ban hop giao ban tuan",
    targetDocId: "00000000-0000-4000-9100-000000000006",
    targetKind: "DOC",
    targetTitle: "Biên bản họp giao ban tuần khối kỹ thuật",
    targetContent:
      "Ghi nhận tiến độ khắc phục sự cố tồn đọng trong biên bản họp giao ban tuần sáng thứ hai của các nhóm phát triển.",
    description: "Không dấu với ê, ả, ọ, ầ",
  },
  {
    id: "U07",
    category: "unaccented",
    query: "cau hinh canh bao giam sat",
    targetDocId: "00000000-0000-4000-9100-000000000007",
    targetKind: "WIKI_PAGE",
    targetTitle: "Cấu hình cảnh báo giám sát hạ tầng",
    targetContent:
      "Thiết lập ngưỡng tiêu thụ bộ nhớ và CPU trong tệp cấu hình cảnh báo giám sát hạ tầng gửi trực tiếp tới nhóm trực ca.",
    description: "Không dấu với ấ, ì, ả, á",
  },
  {
    id: "U08",
    category: "unaccented",
    query: "tai lieu kien truc phan tang",
    targetDocId: "00000000-0000-4000-9100-000000000008",
    targetKind: "WIKI_PAGE",
    targetTitle: "Tài liệu kiến trúc phân tầng dịch vụ",
    targetContent:
      "Mô tả ranh giới giao tiếp giữa giao diện, cổng kết nối và tầng lưu trữ trong tài liệu kiến trúc phân tầng dịch vụ.",
    description: "Không dấu với à, ệ, ế, ú, â, ầ",
  },
  {
    id: "U09",
    category: "unaccented",
    query: "phan quyen truy cap khach moi",
    targetDocId: "00000000-0000-4000-9100-000000000009",
    targetKind: "MESSAGE",
    targetTitle: "Thảo luận kiểm toán truy cập",
    targetContent:
      "Anh chị kiểm tra lại luồng phân quyền truy cập khách mời ngoài tổ chức để tránh lộ danh sách thành viên nội bộ nhé.",
    description: "Tin nhắn hội thoại không dấu (â, ề, ậ, á, ờ)",
  },
  {
    id: "U10",
    category: "unaccented",
    query: "toi uu truy van chi muc",
    targetDocId: "00000000-0000-4000-9100-000000000010",
    targetKind: "MESSAGE",
    targetTitle: "Kênh kỹ thuật cơ sở dữ liệu",
    targetContent:
      "Nhóm vừa hoàn tất tối ưu truy vấn chỉ mục trên bảng lịch sử phiên giúp giảm một nửa thời gian phản hồi giờ cao điểm.",
    description: "Không dấu với ố, ư, ấ, ỉ, ụ",
  },
  {
    id: "U11",
    category: "unaccented",
    query: "ngan sach ha tang may chu",
    targetDocId: "00000000-0000-4000-9100-000000000011",
    targetKind: "DOC",
    targetTitle: "Ngân sách hạ tầng máy chủ năm tới",
    targetContent:
      "Bảng dự toán chi tiết ngân sách hạ tầng máy chủ lưu trữ và băng thông mạng dự phòng cho năm tài chính tiếp theo.",
    description: "Không dấu với â, á, ạ, ầ, ủ",
  },
  {
    id: "U12",
    category: "unaccented",
    query: "quy uoc phat hanh phien ban",
    targetDocId: "00000000-0000-4000-9100-000000000012",
    targetKind: "WIKI_PAGE",
    targetTitle: "Quy ước phát hành phiên bản ngữ nghĩa",
    targetContent:
      "Áp dụng thống nhất quy ước phát hành phiên bản ngữ nghĩa ba chữ số cho toàn bộ gói thư viện dùng chung trong kho mã.",
    description: "Không dấu với ướ, á, à, ê, ả",
  },
  {
    id: "U13",
    category: "unaccented",
    query: "kiem tra truoc trien khai",
    targetDocId: "00000000-0000-4000-9100-000000000013",
    targetKind: "WIKI_PAGE",
    targetTitle: "Danh mục kiểm tra trước triển khai máy chủ thật",
    targetContent:
      "Mọi kỹ sư trực phát hành phải tích chọn đầy đủ danh mục kiểm tra trước triển khai máy chủ thật trước khi mở cổng mạng.",
    description: "Không dấu với ể, ướ, ể",
  },
  {
    id: "U14",
    category: "unaccented",
    query: "lich truc su co cuoi tuan",
    targetDocId: "00000000-0000-4000-9100-000000000014",
    targetKind: "MESSAGE",
    targetTitle: "Kênh vận hành hệ thống",
    targetContent:
      "Mình vừa cập nhật lịch trực sự cố cuối tuần cho tháng mười hai, anh em xem ca trực của mình để chủ động bàn giao.",
    description: "Không dấu với ị, ự, ự, ố, ố, ầ",
  },

  // =========================================================================
  // NHÓM 2: CHỮ đ / Đ TIẾNG VIỆT (d_stroke — 14 truy vấn kiểm chứng NFD đ -> d)
  // =========================================================================
  {
    id: "D01",
    category: "d_stroke",
    query: "duong dan cau hinh he thong",
    targetDocId: "00000000-0000-4000-9200-000000000001",
    targetKind: "WIKI_PAGE",
    targetTitle: "Đường dẫn cấu hình hệ thống môi trường thật",
    targetContent:
      "Tất cả biến bí mật được nạp từ đường dẫn cấu hình hệ thống chỉ đọc và kiểm tra nghiêm ngặt ngay khi khởi chạy.",
    description: "Chữ Đ hoa đầu câu + đ thường ('Đường dẫn' -> 'duong dan')",
  },
  {
    id: "D02",
    category: "d_stroke",
    query: "dong bo du lieu da chieu",
    targetDocId: "00000000-0000-4000-9200-000000000002",
    targetKind: "DOC",
    targetTitle: "Đồng bộ dữ liệu đa chiều giữa các phân hệ",
    targetContent:
      "Thiết kế luồng sự kiện đảm bảo đồng bộ dữ liệu đa chiều không làm nghẽn giao dịch chính khi lưu lượng tăng đột biến.",
    description: "Ba chữ đ/Đ liên tiếp ('Đồng', 'đa', 'đột')",
  },
  {
    id: "D03",
    category: "d_stroke",
    query: "dinh danh dien tu hai lop",
    targetDocId: "00000000-0000-4000-9200-000000000003",
    targetKind: "WIKI_PAGE",
    targetTitle: "Định danh điện tử hai lớp cho quản trị viên",
    targetContent:
      "Bắt buộc kích hoạt định danh điện tử hai lớp trước khi cấp quyền thao tác vào cụm cơ sở dữ liệu trung tâm.",
    description: "Hai chữ Đ/đ liền nhau ('Định danh điện tử')",
  },
  {
    id: "D04",
    category: "d_stroke",
    query: "dieu khoan hop dong doi tac",
    targetDocId: "00000000-0000-4000-9200-000000000004",
    targetKind: "DOC",
    targetTitle: "Điều khoản hợp đồng đối tác chiến lược",
    targetContent:
      "Phòng pháp chế rà soát kỹ điều khoản hợp đồng đối tác chiến lược liên quan tới cam kết bảo vệ dữ liệu cá nhân.",
    description: "Ba chữ đ/Đ ('Điều', 'đồng', 'đối')",
  },
  {
    id: "D05",
    category: "d_stroke",
    query: "danh gia do tre dau cuoi",
    targetDocId: "00000000-0000-4000-9200-000000000005",
    targetKind: "DOC",
    targetTitle: "Đánh giá độ trễ đầu cuối kênh đông người",
    targetContent:
      "Báo cáo thực nghiệm đánh giá độ trễ đầu cuối kênh đông người ở mốc năm trăm và một nghìn kết nối đồng thời.",
    description: "Bốn chữ đ/Đ ('Đánh', 'độ', 'đầu', 'đông')",
  },
  {
    id: "D06",
    category: "d_stroke",
    query: "doi mat khau dinh ky",
    targetDocId: "00000000-0000-4000-9200-000000000006",
    targetKind: "WIKI_PAGE",
    targetTitle: "Đổi mật khẩu định kỳ và xoay vòng khóa",
    targetContent:
      "Quy tắc bắt buộc đổi mật khẩu định kỳ chín mươi ngày một lần đối với các khóa dịch vụ nội bộ quan trọng.",
    description: "Hai chữ Đ/đ ('Đổi', 'định')",
  },
  {
    id: "D07",
    category: "d_stroke",
    query: "diem nghen doc ghi dong thoi",
    targetDocId: "00000000-0000-4000-9200-000000000007",
    targetKind: "MESSAGE",
    targetTitle: "Phân tích tải cơ sở dữ liệu",
    targetContent:
      "Chúng ta đã cô lập được điểm nghẽn đọc ghi đồng thời trên bảng cấp số thứ tự bằng truy vấn gộp một lượt.",
    description: "Ba chữ đ ('điểm', 'đọc', 'đồng')",
  },
  {
    id: "D08",
    category: "d_stroke",
    query: "don de nghi thanh toan cong tac",
    targetDocId: "00000000-0000-4000-9200-000000000008",
    targetKind: "DOC",
    targetTitle: "Đơn đề nghị thanh toán công tác phí",
    targetContent:
      "Biểu mẫu hướng dẫn lập đơn đề nghị thanh toán công tác phí kèm hóa đơn điện tử hợp lệ gửi bộ phận kế toán.",
    description: "Hai chữ Đ/đ đầu cụm ('Đơn đề nghị')",
  },
  {
    id: "D09",
    category: "d_stroke",
    query: "quy dinh dong dau xac minh",
    targetDocId: "00000000-0000-4000-9200-000000000009",
    targetKind: "WIKI_PAGE",
    targetTitle: "Quy định đóng dấu xác minh trang tri thức",
    targetContent:
      "Chủ sở hữu trang chịu trách nhiệm thực hiện quy định đóng dấu xác minh trang tri thức trước khi hết hạn hiệu lực.",
    description: "Ba chữ đ ('định', 'đóng', 'dấu' vs 'đóng')",
  },
  {
    id: "D10",
    category: "d_stroke",
    query: "so do luong du lieu su kien",
    targetDocId: "00000000-0000-4000-9200-000000000010",
    targetKind: "WIKI_PAGE",
    targetTitle: "Sơ đồ luồng dữ liệu sự kiện bất đồng bộ",
    targetContent:
      "Minh họa chi tiết sơ đồ luồng dữ liệu sự kiện từ giao dịch ghi gốc qua bảng trung gian tới các bộ tiêu thụ.",
    description: "Chữ đ giữa câu ('Sơ đồ')",
  },
  {
    id: "D11",
    category: "d_stroke",
    query: "che do chi doc khi thu hoi",
    targetDocId: "00000000-0000-4000-9200-000000000011",
    targetKind: "MESSAGE",
    targetTitle: "Kiểm thử cộng tác tài liệu",
    targetContent:
      "Đã xác nhận trình soạn thảo chuyển ngay sang chế độ chỉ đọc khi thu hồi quyền biên tập của người dùng đang mở.",
    description: "Hai chữ đ ('chế độ', 'chỉ đọc')",
  },
  {
    id: "D12",
    category: "d_stroke",
    query: "dia chi may chu du phong",
    targetDocId: "00000000-0000-4000-9200-000000000012",
    targetKind: "WIKI_PAGE",
    targetTitle: "Địa chỉ máy chủ dự phòng vùng thảm họa",
    targetContent:
      "Danh mục địa chỉ máy chủ dự phòng vùng thảm họa dùng để chuyển đổi dự phòng khi trung tâm dữ liệu chính gián đoạn.",
    description: "Chữ Đ đầu từ ('Địa chỉ')",
  },
  {
    id: "D13",
    category: "d_stroke",
    query: "doan ma kiem thu don vi",
    targetDocId: "00000000-0000-4000-9200-000000000013",
    targetKind: "MESSAGE",
    targetTitle: "Trao đổi review PR",
    targetContent:
      "Nhờ bạn bổ sung thêm đoạn mã kiểm thử đơn vị cho nhánh từ chối tập tin vượt quá dung lượng cho phép.",
    description: "Hai chữ đ ('đoạn mã', 'đơn vị')",
  },
  {
    id: "D14",
    category: "d_stroke",
    query: "dang xuat tat ca thiet bi",
    targetDocId: "00000000-0000-4000-9200-000000000014",
    targetKind: "WIKI_PAGE",
    targetTitle: "Đăng xuất tất cả thiết bị đang hoạt động",
    targetContent:
      "Khi phát hiện dấu hiệu bất thường, người dùng có thể bấm đăng xuất tất cả thiết bị đang hoạt động để hủy toàn bộ phiên.",
    description: "Hai chữ Đ/đ ('Đăng xuất', 'đang')",
  },

  // =========================================================================
  // NHÓM 3: SAI CHÍNH TẢ NHẸ / LỖI GÕ 1–2 KÝ TỰ (typo_tolerance — 14 truy vấn)
  // =========================================================================
  {
    id: "T01",
    category: "typo_tolerance",
    query: "kich ban trien khia khong gian doan",
    targetDocId: "00000000-0000-4000-9300-000000000001",
    targetKind: "WIKI_PAGE",
    targetTitle: "Kịch bản triển khai không gián đoạn",
    targetContent:
      "Áp dụng chiến lược lăn bánh từng bước theo kịch bản triển khai không gián đoạn để giữ kết nối người dùng ổn định.",
    description: "Đảo chữ cái liền kề ('khia' -> 'khai')",
  },
  {
    id: "T02",
    category: "typo_tolerance",
    query: "xac thuc hai yeu tto bat buoc",
    targetDocId: "00000000-0000-4000-9300-000000000002",
    targetKind: "WIKI_PAGE",
    targetTitle: "Cơ chế xác thực hai yếu tố bắt buộc",
    targetContent:
      "Tài khoản chủ sở hữu không gian làm việc phải bật cơ chế xác thực hai yếu tố bắt buộc trước khi mời thành viên.",
    description: "Gõ đúp phụ âm ('tto' -> 'tố')",
  },
  {
    id: "T03",
    category: "typo_tolerance",
    query: "quy trinh sao luu khio phuc",
    targetDocId: "00000000-0000-4000-9300-000000000003",
    targetKind: "DOC",
    targetTitle: "Quy trình sao lưu khôi phục thảm họa",
    targetContent:
      "Diễn tập định kỳ quy trình sao lưu khôi phục thảm họa nhằm xác minh tính toàn vẹn của bản ghi phân quyền.",
    description: "Đảo nguyên âm ('khio' -> 'khôi')",
  },
  {
    id: "T04",
    category: "typo_tolerance",
    query: "ma tran phan queyn thanh vien",
    targetDocId: "00000000-0000-4000-9300-000000000004",
    targetKind: "WIKI_PAGE",
    targetTitle: "Ma trận phân quyền thành viên theo không gian",
    targetContent:
      "Bảng đối chiếu chi tiết ma trận phân quyền thành viên theo không gian giữa vai trò quản trị, thành viên và khách mời.",
    description: "Đảo chữ 'queyn' -> 'quyền'",
  },
  {
    id: "T05",
    category: "typo_tolerance",
    query: "bao cao kiem thu hieu nnag",
    targetDocId: "00000000-0000-4000-9300-000000000005",
    targetKind: "DOC",
    targetTitle: "Báo cáo kiểm thử hiệu năng tải cao",
    targetContent:
      "Tổng hợp phân vị chín mươi lăm và chín mươi chín trong báo cáo kiểm thử hiệu năng tải cao lặp ba vòng độc lập.",
    description: "Gõ nhầm 'nnag' -> 'năng'",
  },
  {
    id: "T06",
    category: "typo_tolerance",
    query: "soan thao tai lieu cong tacc",
    targetDocId: "00000000-0000-4000-9300-000000000006",
    targetKind: "DOC",
    targetTitle: "Soạn thảo tài liệu cộng tác thời gian thực",
    targetContent:
      "Kiến trúc hợp nhất trạng thái không xung đột phục vụ soạn thảo tài liệu cộng tác thời gian thực cho nhiều người dùng.",
    description: "Dư ký tự cuối 'tacc' -> 'tác'",
  },
  {
    id: "T07",
    category: "typo_tolerance",
    query: "thiet lap canh bao vuot ngoung",
    targetDocId: "00000000-0000-4000-9300-000000000007",
    targetKind: "WIKI_PAGE",
    targetTitle: "Thiết lập cảnh báo vượt ngưỡng bộ nhớ đệm",
    targetContent:
      "Hướng dẫn thiết lập cảnh báo vượt ngưỡng bộ nhớ đệm khi tỷ lệ chiếm dụng tiến sát tám mươi phần trăm giới hạn.",
    description: "Đảo 'ngoung' -> 'ngưỡng'",
  },
  {
    id: "T08",
    category: "typo_tolerance",
    query: "khoi phuc lich su phien bna",
    targetDocId: "00000000-0000-4000-9300-000000000008",
    targetKind: "MESSAGE",
    targetTitle: "Hỗ trợ người dùng biên tập",
    targetContent:
      "Bạn mở thanh bên phải để xem trước và khôi phục lịch sử phiên bản đã đặt tên mà không làm mất bản hiện tại.",
    description: "Đảo 'bna' -> 'bản'",
  },
  {
    id: "T09",
    category: "typo_tolerance",
    query: "duy tri ket noi websokcet on dinh",
    targetDocId: "00000000-0000-4000-9300-000000000009",
    targetKind: "WIKI_PAGE",
    targetTitle: "Duy trì kết nối WebSocket ổn định qua tường lửa",
    targetContent:
      "Sử dụng nhịp tim hai chiều ba mươi giây giúp duy trì kết nối WebSocket ổn định qua tường lửa và bộ cân bằng tải.",
    description: "Thuật ngữ kỹ thuật đảo chữ 'websokcet' -> 'WebSocket'",
  },
  {
    id: "T10",
    category: "typo_tolerance",
    query: "tien trinh dong bo chi mcu",
    targetDocId: "00000000-0000-4000-9300-000000000010",
    targetKind: "DOC",
    targetTitle: "Tiến trình đồng bộ chỉ mục tìm kiếm toàn cục",
    targetContent:
      "Cơ chế đối chiếu phiên bản tuần tự trong tiến trình đồng bộ chỉ mục tìm kiếm toàn cục đảm bảo lệnh xóa luôn thắng.",
    description: "Đảo 'mcu' -> 'mục' kèm chữ đ không dấu",
  },
  {
    id: "T11",
    category: "typo_tolerance",
    query: "chuyen giao chu so huuu trang",
    targetDocId: "00000000-0000-4000-9300-000000000011",
    targetKind: "WIKI_PAGE",
    targetTitle: "Chuyển giao chủ sở hữu trang khi nhân sự nghỉ",
    targetContent:
      "Hệ thống tự động chuyển giao chủ sở hữu trang khi nhân sự nghỉ việc sang chủ không gian làm việc trong một giao dịch.",
    description: "Dư chữ cái 'huuu' -> 'hữu'",
  },
  {
    id: "T12",
    category: "typo_tolerance",
    query: "ngan chan tan cong kich ban xsss",
    targetDocId: "00000000-0000-4000-9300-000000000012",
    targetKind: "WIKI_PAGE",
    targetTitle: "Ngăn chặn tấn công kịch bản XSS trình soạn thảo",
    targetContent:
      "Kiểm tra giao thức liên kết an toàn nhằm ngăn chặn tấn công kịch bản XSS trình soạn thảo ngay tại tầng hiển thị.",
    description: "Gõ dư ký tự 'xsss' -> 'XSS'",
  },
  {
    id: "T13",
    category: "typo_tolerance",
    query: "gioi han toc do truy vna",
    targetDocId: "00000000-0000-4000-9300-000000000013",
    targetKind: "MESSAGE",
    targetTitle: "Thảo luận bảo vệ cổng tìm kiếm",
    targetContent:
      "Cần bật giới hạn tốc độ truy vấn theo từng người dùng để ngăn hành vi quét tự động làm nghẽn bộ máy tìm kiếm.",
    description: "Đảo 'vna' -> 'vấn'",
  },
  {
    id: "T14",
    category: "typo_tolerance",
    query: "khoi tao khong gina lam viec",
    targetDocId: "00000000-0000-4000-9300-000000000014",
    targetKind: "DOC",
    targetTitle: "Khởi tạo không gian làm việc cho phòng ban mới",
    targetContent:
      "Tài liệu hướng dẫn quản trị viên khởi tạo không gian làm việc cho phòng ban mới kèm các kênh mặc định ban đầu.",
    description: "Đảo 'gina' -> 'gian'",
  },

  // =========================================================================
  // NHÓM 4: TỪ GHÉP TIẾNG VIỆT & CỤM THUẬT NGỮ SÁT NGHĨA (compound_words — 14 truy vấn)
  // (Các âm tiết đơn lẻ xuất hiện rải rác dày đặc trong 50k tài liệu nhiễu;
  //  đòi hỏi ưu tiên độ gần cụm từ / từ ghép chính xác)
  // =========================================================================
  {
    id: "C01",
    category: "compound_words",
    query: "cơ sở dữ liệu phân vùng",
    targetDocId: "00000000-0000-4000-9400-000000000001",
    targetKind: "WIKI_PAGE",
    targetTitle: "Thiết kế cơ sở dữ liệu phân vùng theo tháng",
    targetContent:
      "Chiến lược tách bảng tin nhắn lớn thành cơ sở dữ liệu phân vùng theo tháng giúp thao tác dọn dẹp dữ liệu cũ tức thì.",
    description: "Từ ghép 'cơ sở dữ liệu' + 'phân vùng'",
  },
  {
    id: "C02",
    category: "compound_words",
    query: "kiểm soát truy cập mức dòng",
    targetDocId: "00000000-0000-4000-9400-000000000002",
    targetKind: "WIKI_PAGE",
    targetTitle: "Cưỡng chế kiểm soát truy cập mức dòng đa khách thuê",
    targetContent:
      "Mọi bảng nghiệp vụ đều bật cưỡng chế kiểm soát truy cập mức dòng đa khách thuê kết hợp biến ngữ cảnh cục bộ giao dịch.",
    description: "Từ ghép 'kiểm soát truy cập mức dòng' (RLS)",
  },
  {
    id: "C03",
    category: "compound_words",
    query: "hàng đợi sự kiện bất đồng bộ",
    targetDocId: "00000000-0000-4000-9400-000000000003",
    targetKind: "DOC",
    targetTitle: "Kiến trúc hàng đợi sự kiện bất đồng bộ đáng tin cậy",
    targetContent:
      "Kết hợp bảng hộp thư đi trong giao dịch với hàng đợi sự kiện bất đồng bộ giúp không bỏ sót thông điệp khi khởi động lại.",
    description: "Từ ghép 'hàng đợi sự kiện' + 'bất đồng bộ'",
  },
  {
    id: "C04",
    category: "compound_words",
    query: "thu hồi quyền tức thời",
    targetDocId: "00000000-0000-4000-9400-000000000004",
    targetKind: "DOC",
    targetTitle: "Cơ chế thu hồi quyền tức thời trên kết nối mở",
    targetContent:
      "Kết hợp thông báo đẩy nội bộ và vòng rà soát định kỳ để bảo đảm thu hồi quyền tức thời ngay cả khi rớt gói tin.",
    description: "Cụm từ ghép 'thu hồi quyền tức thời'",
  },
  {
    id: "C05",
    category: "compound_words",
    query: "trí tuệ nhân tạo nội bộ",
    targetDocId: "00000000-0000-4000-9400-000000000005",
    targetKind: "DOC",
    targetTitle: "Quy chuẩn sử dụng trí tuệ nhân tạo nội bộ an toàn",
    targetContent:
      "Không gửi mã nguồn bí mật ra dịch vụ bên ngoài mà chỉ dùng cổng trí tuệ nhân tạo nội bộ đã ký thỏa thuận bảo mật.",
    description: "Từ ghép 4 âm tiết 'trí tuệ nhân tạo' + 'nội bộ'",
  },
  {
    id: "C06",
    category: "compound_words",
    query: "chữ ký số doanh nghiệp",
    targetDocId: "00000000-0000-4000-9400-000000000006",
    targetKind: "WIKI_PAGE",
    targetTitle: "Quản lý thiết bị chữ ký số doanh nghiệp",
    targetContent:
      "Quy trình bàn giao khóa phần cứng chữ ký số doanh nghiệp khi ký duyệt tờ trình mua sắm thiết bị hạ tầng.",
    description: "Từ ghép 'chữ ký số' + 'doanh nghiệp'",
  },
  {
    id: "C07",
    category: "compound_words",
    query: "mã hóa đầu cuối tệp đính kèm",
    targetDocId: "00000000-0000-4000-9400-000000000007",
    targetKind: "DOC",
    targetTitle: "Phương án mã hóa đầu cuối tệp đính kèm nhạy cảm",
    targetContent:
      "Đề xuất lộ trình bổ sung mã hóa đầu cuối tệp đính kèm nhạy cảm cho các phòng ban pháp chế và tài chính.",
    description: "Từ ghép 'mã hóa đầu cuối' + 'tệp đính kèm'",
  },
  {
    id: "C08",
    category: "compound_words",
    query: "cân bằng tải đa tiến trình",
    targetDocId: "00000000-0000-4000-9400-000000000008",
    targetKind: "WIKI_PAGE",
    targetTitle: "Mô hình cân bằng tải đa tiến trình cổng kết nối",
    targetContent:
      "Khi vượt tám trăm kết nối đồng thời trên một nhân, hệ thống mở rộng bằng cân bằng tải đa tiến trình qua kênh phát tán.",
    description: "Từ ghép 'cân bằng tải' + 'đa tiến trình'",
  },
  {
    id: "C09",
    category: "compound_words",
    query: "kiến trúc nguyên khối mô đun",
    targetDocId: "00000000-0000-4000-9400-000000000009",
    targetKind: "WIKI_PAGE",
    targetTitle: "Lựa chọn kiến trúc nguyên khối mô đun dễ vận hành",
    targetContent:
      "Giữ hệ thống ở dạng kiến trúc nguyên khối mô đun tách rõ ranh giới miền giúp một kỹ sư vận hành trọn vẹn toàn hệ thống.",
    description: "Từ ghép chuyên ngành 'kiến trúc nguyên khối mô đun'",
  },
  {
    id: "C10",
    category: "compound_words",
    query: "nhật ký kiểm toán bất biến",
    targetDocId: "00000000-0000-4000-9400-000000000010",
    targetKind: "WIKI_PAGE",
    targetTitle: "Lưu trữ nhật ký kiểm toán bất biến cho thao tác nhạy cảm",
    targetContent:
      "Mọi hành động thu hồi thành viên hay chuyển quyền sở hữu đều ghi vào bảng nhật ký kiểm toán bất biến kèm dấu thời gian.",
    description: "Từ ghép 'nhật ký kiểm toán' + 'bất biến'",
  },
  {
    id: "C11",
    category: "compound_words",
    query: "khóa phân tán chống trùng lặp",
    targetDocId: "00000000-0000-4000-9400-000000000011",
    targetKind: "MESSAGE",
    targetTitle: "Trao đổi tối ưu gộp truy vấn",
    targetContent:
      "Cổng kết nối sử dụng khóa phân tán chống trùng lặp trong bộ nhớ đệm để bốn máy trạm chỉ gọi nguồn dữ liệu đúng một lần.",
    description: "Từ ghép 'khóa phân tán' + 'chống trùng lặp'",
  },
  {
    id: "C12",
    category: "compound_words",
    query: "thỏa thuận mức dịch vụ cam kết",
    targetDocId: "00000000-0000-4000-9400-000000000012",
    targetKind: "DOC",
    targetTitle: "Chỉ tiêu thỏa thuận mức dịch vụ cam kết với khách hàng",
    targetContent:
      "Xác định rõ mục tiêu thời gian hoạt động và điểm khôi phục dữ liệu trong thỏa thuận mức dịch vụ cam kết năm nay.",
    description: "Từ ghép 'thỏa thuận mức dịch vụ' (SLA)",
  },
  {
    id: "C13",
    category: "compound_words",
    query: "môi trường tiền phát hành",
    targetDocId: "00000000-0000-4000-9400-000000000013",
    targetKind: "MESSAGE",
    targetTitle: "Kênh điều phối phát hành",
    targetContent:
      "Bản dựng mới đã vượt qua toàn bộ bài kiểm tra khói trên môi trường tiền phát hành và sẵn sàng chờ phê duyệt cuối.",
    description: "Từ ghép 'môi trường tiền phát hành' (staging)",
  },
  {
    id: "C14",
    category: "compound_words",
    query: "chứng chỉ bảo mật tự động gia hạn",
    targetDocId: "00000000-0000-4000-9400-000000000014",
    targetKind: "WIKI_PAGE",
    targetTitle: "Cấu hình chứng chỉ bảo mật tự động gia hạn tại biên",
    targetContent:
      "Máy chủ đảo ngược đảm nhiệm cấp phát và quản lý chứng chỉ bảo mật tự động gia hạn trước ba mươi ngày hết hạn.",
    description: "Từ ghép 'chứng chỉ bảo mật' + 'tự động gia hạn'",
  },
];
