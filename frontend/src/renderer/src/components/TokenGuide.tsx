import { useId, useRef, useState } from 'react'
import infoIcon from '../assets/token-guide-info.svg'
import lockIcon from '../assets/token-guide-lock.svg'
import warningIcon from '../assets/token-guide-warning.svg'
import './token-guide.css'

const vkDocs = 'https://vk.com/dev/access_token'
const vkUserDocs = 'https://vk.com/dev/implicit_flow_user'

const guides = [
  {
    label: 'Сервисный ключ',
    description:
      'Токен — это ключ доступа к VK API: без него приложение не сможет получать записи. Получение займёт около 5 минут.',
    link: { url: 'https://dev.vk.com/', label: 'Открыть dev.vk.com ↗' },
    steps: [
      [
        'Откройте страницу для разработчиков',
        'Войдите в свой аккаунт VK и перейдите на dev.vk.com.'
      ],
      [
        'Создайте приложение',
        'Нажмите «Создать приложение», выберите тип Standalone и введите любое название, например Snowball. VK может попросить подтвердить действие кодом или в мобильном приложении.'
      ],
      ['Откройте настройки приложения', 'В меню приложения выберите раздел «Настройки».'],
      ['Скопируйте сервисный ключ', 'Найдите поле «Сервисный ключ доступа» и скопируйте его.'],
      [
        'Вставьте ключ в приложение',
        'Закройте это окно, вставьте ключ в поле «Токен доступа» и нажмите «Проверить токен».'
      ]
    ],
    notice: {
      icon: infoIcon,
      title: 'Сервисный ключ даёт доступ только к открытым данным',
      text: 'Для закрытых сообществ нужен пользовательский токен (вторая вкладка).'
    }
  },
  {
    label: 'Пользовательский токен',
    description:
      'Нужен, если сбор должен охватывать закрытые сообщества, к которым у вас есть доступ. Получить его сложнее, поэтому без особой причины используйте сервисный ключ.',
    link: { url: vkUserDocs, label: 'Открыть инструкцию VK ↗' },
    steps: [
      [
        'Откройте официальную инструкцию VK',
        'Там описано, как авторизовать пользователя и получить токен.'
      ],
      [
        'Создайте Standalone-приложение',
        'Если вы уже создавали его для сервисного ключа, используйте то же приложение.'
      ],
      [
        'Запросите нужные права',
        'Выберите права, которые нужны для чтения сообществ и записей, и подтвердите доступ.'
      ],
      [
        'Скопируйте токен',
        'После подтверждения VK покажет токен. Копируйте только само значение токена, без остального текста.'
      ],
      [
        'Вставьте токен в приложение',
        'Закройте это окно, вставьте токен в поле «Токен доступа» и нажмите «Проверить токен».'
      ]
    ],
    notice: {
      icon: warningIcon,
      title: 'Этот токен даёт доступ к вашему аккаунту',
      text: 'Не передавайте его другим людям и не публикуйте.'
    }
  }
]

export default function TokenGuide(): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  const id = useId()
  const [selectedTab, setSelectedTab] = useState(0)
  const guide = guides[selectedTab]

  function openGuide(): void {
    setSelectedTab(0)
    dialog.current?.showModal()
  }

  return (
    <>
      <button className="token-guide-trigger" type="button" onClick={openGuide}>
        Где взять токен?
      </button>

      <dialog className="token-guide" ref={dialog} aria-labelledby={id + '-title'}>
        <article className="token-guide-card">
          <header className="token-guide-header">
            <h2 id={id + '-title'}>Как получить токен VK</h2>
            <form method="dialog">
              <button className="token-guide-dismiss" type="submit" aria-label="Закрыть инструкцию">
                ✕
              </button>
            </form>
          </header>

          <div className="token-guide-tabs" role="tablist" aria-label="Тип токена">
            {guides.map(({ label }, index) => (
              <button
                key={label}
                ref={(element) => {
                  tabs.current[index] = element
                }}
                id={id + '-tab-' + index}
                aria-controls={id + '-panel'}
                aria-selected={selectedTab === index}
                tabIndex={selectedTab === index ? 0 : -1}
                type="button"
                role="tab"
                onClick={() => setSelectedTab(index)}
                onKeyDown={(event) => {
                  const firstTab = event.key === 'Home'
                  const lastTab = event.key === 'End'
                  if (
                    !firstTab &&
                    !lastTab &&
                    event.key !== 'ArrowLeft' &&
                    event.key !== 'ArrowRight'
                  ) {
                    return
                  }

                  event.preventDefault()
                  const nextTab = firstTab ? 0 : lastTab ? 1 : 1 - index
                  setSelectedTab(nextTab)
                  tabs.current[nextTab]?.focus()
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div id={id + '-panel'} role="tabpanel" aria-labelledby={id + '-tab-' + selectedTab}>
            <p className="token-guide-intro">{guide.description}</p>
            <ol className="token-guide-steps">
              {guide.steps.map(([title, description], index) => (
                <li key={title}>
                  <span className="token-guide-step-number" aria-hidden="true">
                    {index + 1}
                  </span>
                  <h3>{title}</h3>
                  <p>{description}</p>
                  {index === 0 && (
                    <a
                      className="button button-outline"
                      href={guide.link.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {guide.link.label}
                    </a>
                  )}
                </li>
              ))}
            </ol>

            <div
              className={
                selectedTab === 0 ? 'token-guide-note' : 'token-guide-note token-guide-note-warning'
              }
            >
              <img src={guide.notice.icon} alt="" />
              <div>
                <strong>{guide.notice.title}</strong>
                <p>{guide.notice.text}</p>
              </div>
            </div>

            <div className="token-guide-note token-guide-note-privacy">
              <img src={lockIcon} alt="" />
              <div>
                <strong>Никому не передавайте токен</strong>
                <p>В приложении он не записывается в логи.</p>
              </div>
            </div>

            <div className="token-guide-note token-guide-note-outline">
              <img src={infoIcon} alt="" />
              <p>
                Названия кнопок в VK могут отличаться: интерфейс меняется. Если не нашли нужное,
                откройте официальную инструкцию.
              </p>
            </div>
          </div>

          <footer className="token-guide-actions">
            <a className="button button-outline" href={vkDocs} target="_blank" rel="noreferrer">
              Инструкция VK ↗
            </a>
            <form method="dialog">
              <button className="button button-primary" type="submit">
                Закрыть
              </button>
            </form>
          </footer>
        </article>
      </dialog>
    </>
  )
}
