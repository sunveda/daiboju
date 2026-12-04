// TODO(review): native speakers should review the deletion confirmation and receipt before launch.
export const unsubscribeText = {
  en: {
    checkAgain: 'Check registration again',
    inactive: 'No active registration matches this link. If you signed up again, use the deletion link from your latest sign-up confirmation. On LINE, send STOP to Daiboju.',
    ask: 'Stop alerts and delete the data for this registration?',
    remove: 'Delete my registration',
    done: 'This registration has been deleted. Alerts for it have stopped.',
    retry: 'We could not confirm the registration status. Open the link again to retry.',
    invalid: 'This deletion link is invalid.',
  },
  ja: {
    checkAgain: '登録状況を再確認する',
    inactive: 'このリンクに対応する有効な登録はありません。再登録した場合は、最新の登録確認にある削除リンクを使用してください。LINE の場合は Daiboju に「停止」と送信してください。',
    ask: 'この登録の通知を停止し、登録データを削除しますか？',
    remove: '登録を削除する',
    done: 'この登録を削除しました。この登録への通知は停止しました。',
    retry: '登録状況を確認できませんでした。リンクをもう一度開いてください。',
    invalid: 'この削除リンクは無効です。',
  },
  zh: {
    checkAgain: '重新检查注册状态',
    inactive: '此链接没有对应的有效注册。如果您已重新注册，请使用最新注册确认中的删除链接。使用 LINE 时，请向 Daiboju 发送 STOP。',
    ask: '要停止接收此注册的提醒并删除注册数据吗？',
    remove: '删除此注册',
    done: '此注册已删除，相关提醒已停止。',
    retry: '无法确认注册状态。请重新打开链接再试一次。',
    invalid: '此删除链接无效。',
  },
  ko: {
    checkAgain: '등록 상태 다시 확인',
    inactive: '이 링크에 해당하는 활성 등록이 없습니다. 다시 등록했다면 가장 최근 등록 확인에 있는 삭제 링크를 이용하세요. LINE에서는 Daiboju에 STOP을 보내세요.',
    ask: '이 등록의 알림을 중지하고 등록 정보를 삭제할까요?',
    remove: '등록 삭제',
    done: '등록 정보가 삭제되었습니다. 이 등록에 대한 알림이 중지되었습니다.',
    retry: '등록 상태를 확인할 수 없습니다. 링크를 다시 열어 주세요.',
    invalid: '유효하지 않은 삭제 링크입니다.',
  },
  vi: {
    checkAgain: 'Kiểm tra lại trạng thái đăng ký',
    inactive: 'Không có đăng ký nào đang hoạt động tương ứng với liên kết này. Nếu đã đăng ký lại, hãy dùng liên kết xóa trong xác nhận đăng ký mới nhất. Trên LINE, hãy gửi STOP cho Daiboju.',
    ask: 'Bạn muốn ngừng nhận cảnh báo và xóa dữ liệu của lần đăng ký này?',
    remove: 'Xóa đăng ký này',
    done: 'Đăng ký này đã được xóa. Bạn sẽ không còn nhận cảnh báo qua đăng ký này.',
    retry: 'Không thể xác nhận trạng thái đăng ký. Vui lòng mở lại liên kết để thử lại.',
    invalid: 'Liên kết xóa này không hợp lệ.',
  },
  pt: {
    checkAgain: 'Verificar o cadastro novamente',
    inactive: 'Não há cadastro ativo associado a este link. Se você se cadastrou novamente, use o link de exclusão da confirmação de cadastro mais recente. No LINE, envie STOP para Daiboju.',
    ask: 'Quer parar de receber alertas e excluir os dados deste cadastro?',
    remove: 'Excluir este cadastro',
    done: 'Este cadastro foi excluído. Os alertas para ele foram interrompidos.',
    retry:
      'Não foi possível confirmar a situação do cadastro. Abra o link novamente para tentar outra vez.',
    invalid: 'Este link de exclusão é inválido.',
  },
  es: {
    checkAgain: 'Volver a comprobar el registro',
    inactive: 'No hay ningún registro activo asociado a este enlace. Si te registraste de nuevo, usa el enlace de eliminación de la confirmación de registro más reciente. En LINE, envía STOP a Daiboju.',
    ask: '¿Quieres dejar de recibir alertas y eliminar los datos de este registro?',
    remove: 'Eliminar este registro',
    done: 'Se ha eliminado este registro. Ya no recibirás alertas a través de él.',
    retry:
      'No se pudo confirmar el estado del registro. Vuelve a abrir el enlace para intentarlo de nuevo.',
    invalid: 'Este enlace de eliminación no es válido.',
  },
};

export function deletionLanguage(request) {
  const selected = new URL(request.url).searchParams.get('l');
  if (selected && Object.hasOwn(unsubscribeText, selected)) return selected;
  let language = 'en';
  let highest = 0;
  for (const range of (request.headers.get('accept-language') || '').split(',')) {
    const match =
      /^\s*([a-z]+)(?:-[\w-]+)?\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(range);
    if (!match) continue;
    const base = match[1].toLowerCase();
    const weight = Number(match[2] ?? 1);
    if (weight > highest && Object.hasOwn(unsubscribeText, base)) {
      language = base;
      highest = weight;
    }
  }
  return language;
}
