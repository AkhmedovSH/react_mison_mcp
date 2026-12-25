import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startMockApi } from './mock-api.js'
import { ok } from '../src/result.js'

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url))
let mock

before(async () => {
	mock = await startMockApi()
})
after(async () => {
	await mock.close()
})

async function connect(env = {}) {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [ENTRY],
		env: { ...process.env, MISON_API_KEY: 'good-key', MISON_API_URL: mock.url, ...env },
		stderr: 'pipe',
	})
	const client = new Client({ name: 'test', version: '0' })
	await client.connect(transport)
	return client
}

const textOf = (result) => result.content.map((part) => part.text).join('\n')

test('список инструментов: чтение и запись, у записи есть confirmed', async () => {
	const client = await connect()
	const { tools } = await client.listTools()
	const names = tools.map((tool) => tool.name)

	assert.ok(tools.length >= 40, `инструментов ${tools.length}`)
	assert.equal(new Set(names).size, names.length, 'имена уникальны')
	for (const required of ['mison_points', 'mison_olap_report', 'mison_payroll', 'mison_kpi_programs', 'mison_create_receipt', 'mison_order_create', 'mison_reservation_create', 'mison_attendance_mark', 'mison_inventory_preview', 'mison_create_inventory', 'mison_get_inventory', 'mison_inventory_balances', 'mison_transfer_internal', 'mison_transfer_external', 'mison_transfer_recipients', 'mison_transfer_stock', 'mison_get_transfer', 'mison_tables', 'mison_table_call']) {
		assert.ok(names.includes(required), `нет ${required}`)
	}

	const receipt = tools.find((tool) => tool.name === 'mison_create_receipt')
	assert.ok(receipt.inputSchema.properties.confirmed, 'у записи есть confirmed')
	assert.equal(receipt.annotations.readOnlyHint, false)
	assert.equal(tools.find((tool) => tool.name === 'mison_payroll').annotations.readOnlyHint, true)
	assert.equal(tools.find((tool) => tool.name === 'mison_order_cancel').annotations.destructiveHint, true)
	for (const tool of tools) assert.ok(tool.description.length > 30, `описание ${tool.name}`)

	await client.close()
})

test('MISON_MCP_READONLY убирает инструменты записи', async () => {
	const client = await connect({ MISON_MCP_READONLY: 'true' })
	const { tools } = await client.listTools()
	const names = tools.map((tool) => tool.name)
	assert.ok(names.includes('mison_payroll'))
	for (const writeName of ['mison_create_receipt', 'mison_create_inventory', 'mison_transfer_internal', 'mison_transfer_external', 'mison_order_create', 'mison_order_cancel', 'mison_reservation_create', 'mison_attendance_mark']) {
		assert.ok(!names.includes(writeName), `${writeName} не должен быть доступен`)
	}
	await client.close()
})

test('MISON_MCP_GROUPS оставляет core и выбранные группы', async () => {
	const client = await connect({ MISON_MCP_GROUPS: 'receipts' })
	const names = (await client.listTools()).tools.map((tool) => tool.name)
	assert.ok(names.includes('mison_points'), 'core всегда')
	assert.ok(names.includes('mison_create_receipt'))
	assert.ok(!names.includes('mison_payroll'))
	assert.ok(!names.includes('mison_order_create'))
	await client.close()
})

test('параметры чтения уходят в query, массивы — через запятую, пустые отбрасываются', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_cheques',
		arguments: { status: 'closed', date_from: '2026-10-18', date_to: '2026-10-18', order_type_ids: [1, 3], limit: 5, with_items: true },
	})
	assert.ok(!result.isError)
	const request = mock.state.requests.find((item) => item.path === '/reports/cheques')
	assert.deepEqual(request.query, { status: 'closed', date_from: '2026-10-18', date_to: '2026-10-18', order_type_ids: '1,3', limit: '5', with_items: 'true' })
	await client.close()
})

test('основное меню: mison_menus отдаёт id 0, mison_menu с id 0 идёт в /menus/0', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const list = await client.callTool({ name: 'mison_menus', arguments: {} })
	assert.ok(!list.isError)
	assert.match(textOf(list), /"id":\s*0/)
	const menu = await client.callTool({ name: 'mison_menu', arguments: { id: 0, point_id: 'p-1' } })
	assert.ok(!menu.isError, textOf(menu))
	const request = mock.state.requests.find((item) => item.path === '/menus/0')
	assert.deepEqual(request.query, { point_id: 'p-1' })
	await client.close()
})

test('история гостя: client_phone уходит в query как есть', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({ name: 'mison_cheques', arguments: { client_phone: '+998 90 249-77-79', limit: 3 } })
	assert.ok(!result.isError)
	const request = mock.state.requests.find((item) => item.path === '/reports/cheques')
	assert.deepEqual(request.query, { client_phone: '+998 90 249-77-79', limit: '3' })
	await client.close()
})

test('новые параметры отчётов: окончание номера, непроданное, поиск организации, удалённые позиции', async () => {
	const client = await connect()
	const names = (await client.listTools()).tools.map((tool) => tool.name)
	assert.ok(names.includes('mison_deleted_items'))

	const queryOf = async (name, args, path) => {
		mock.state.requests.length = 0
		const result = await client.callTool({ name, arguments: args })
		assert.ok(!result.isError, `${name}: ${textOf(result)}`)
		return mock.state.requests.find((item) => item.path === path).query
	}
	assert.deepEqual(await queryOf('mison_cheques', { client_phone_suffix: '8781', status: 'all', date_from: '2026-10-28', date_to: '2026-10-28' }, '/reports/cheques'), { client_phone_suffix: '8781', status: 'all', date_from: '2026-10-28', date_to: '2026-10-28' })
	assert.deepEqual(await queryOf('mison_products', { types: 'product', sold_from: '2026-10-01', sold_to: '2026-10-27', only_unsold: true }, '/reports/products'), { types: 'product', sold_from: '2026-10-01', sold_to: '2026-10-27', only_unsold: 'true' })
	assert.deepEqual(await queryOf('mison_organizations_debt', { search: 'Бахо' }, '/reports/organizations'), { search: 'Бахо' })
	assert.deepEqual(await queryOf('mison_money_movements', { date_from: '2026-11-01', date_to: '2026-11-30', supplier_id: 2733, date_by: 'document' }, '/reports/money-movements'), { date_from: '2026-11-01', date_to: '2026-11-30', supplier_id: '2733', date_by: 'document' })
	assert.deepEqual(await queryOf('mison_deleted_items', { date_from: '2026-10-26', date_to: '2026-10-26', group_by: 'product' }, '/reports/deleted-items'), { date_from: '2026-10-26', date_to: '2026-10-26', group_by: 'product' })
	await client.close()
})

test('OLAP уходит телом POST', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	await client.callTool({
		name: 'mison_olap_report',
		arguments: { report_type: 'SALES', date_from: '2026-10-01', date_to: '2026-10-07', measures: ['net_amount'], filters: { point_ids: ['p-1'] }, include_totals: true },
	})
	const request = mock.state.requests.find((item) => item.path === '/reports/olap')
	assert.equal(request.method, 'POST')
	assert.deepEqual(request.body.filters, { point_ids: ['p-1'] })
	assert.equal(request.body.include_totals, true)
	await client.close()
})

test('токен берётся один раз и переиспользуется; при 401 обновляется и запрос повторяется', async () => {
	const client = await connect()
	const before = mock.state.tokenCalls
	await client.callTool({ name: 'mison_points', arguments: {} })
	await client.callTool({ name: 'mison_points', arguments: {} })
	assert.equal(mock.state.tokenCalls - before, 1, 'токен запрошен один раз')

	mock.state.expireTokens = true
	mock.state.currentToken = 'tok-rotated-on-server'
	const result = await client.callTool({ name: 'mison_points', arguments: {} })
	assert.ok(!result.isError, textOf(result))
	assert.match(textOf(result), /Чиланзар/)
	assert.equal(mock.state.tokenCalls - before, 2, 'после 401 запрошен новый токен')
	await client.close()
})

test('429: ждёт retry_after и повторяет', async () => {
	const client = await connect()
	mock.state.rateLimitNext = true
	const started = Date.now()
	const result = await client.callTool({ name: 'mison_points', arguments: {} })
	assert.ok(!result.isError, textOf(result))
	assert.ok(Date.now() - started >= 900, 'выдержал паузу')
	await client.close()
})

test('ошибки API превращаются в понятный текст с подсказкой', async () => {
	const client = await connect()
	const forbidden = await client.callTool({ name: 'mison_profit_loss', arguments: { date_from: '2026-10-01', date_to: '2026-10-07' } })
	assert.equal(forbidden.isError, true)
	assert.match(textOf(forbidden), /\(403\).*нет доступа к отчётам/s)
	assert.match(textOf(forbidden), /Интеграции → API-ключи/)

	const notFound = await client.callTool({ name: 'mison_order_status', arguments: { order_id: 777 } })
	assert.equal(notFound.isError, true)
	assert.match(textOf(notFound), /\(404\).*Заказ не найден/s)

	const notPaid = await client.callTool({ name: 'mison_order_status', arguments: { order_id: 779 } })
	assert.equal(notPaid.isError, true)
	assert.match(textOf(notPaid), /\(402\).*не оплачен/s)
	assert.match(textOf(notPaid), /Повторять бесполезно/)

	// Ключ услуги (AI-ассистент): подсказка по коду, а не общая по статусу
	const serviceOrders = await client.callTool({ name: 'mison_order_status', arguments: { order_id: 780 } })
	assert.equal(serviceOrders.isError, true)
	assert.match(textOf(serviceOrders), /\(403\).*не принимает заказы/s)
	assert.match(textOf(serviceOrders), /модуля «Партнёрское API»/)
	assert.doesNotMatch(textOf(serviceOrders), /Интеграции → API-ключи/)

	const serviceUnpaid = await client.callTool({ name: 'mison_order_status', arguments: { order_id: 781 } })
	assert.equal(serviceUnpaid.isError, true)
	assert.match(textOf(serviceUnpaid), /\(402\).*тот же ключ снова заработает/s)
	await client.close()
})

test('валидация параметров: неверная дата отклоняется до запроса', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({ name: 'mison_payroll', arguments: { date_from: '01.10.2026', date_to: '2026-10-07' } })
	assert.equal(result.isError, true)
	assert.equal(mock.state.requests.length, 0)
	await client.close()
})

test('запись без confirmed ничего не отправляет и возвращает итог с external_id', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_create_receipt',
		arguments: { point_id: 'p-1', warehouse_id: 412, supplier_id: 87, items: [{ product_id: 5120, quantity: 24, price: 15000 }] },
	})
	assert.ok(!result.isError)
	assert.match(textOf(result), /НЕ ОТПРАВЛЕНО/)
	assert.match(textOf(result), /Итого: 360\s?000/)
	assert.match(textOf(result), /external_id=mcp-/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/receipts').length, 0, 'запрос не уходил')
	await client.close()
})

test('запись с confirmed уходит с external_id; повтор не плодит дублей', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const args = { point_id: 'p-1', warehouse_id: 412, supplier_id: 87, items: [{ product_id: 5120, quantity: 24, price: 15000 }], external_id: 'TG-1', confirmed: true }

	const first = await client.callTool({ name: 'mison_create_receipt', arguments: args })
	const second = await client.callTool({ name: 'mison_create_receipt', arguments: args })
	assert.ok(!first.isError, textOf(first))
	assert.match(textOf(first), /"duplicate":false/)
	assert.match(textOf(second), /"duplicate":true/)

	const posted = mock.state.requests.filter((item) => item.path === '/receipts')
	assert.equal(posted[0].body.external_id, 'TG-1')
	assert.equal(posted[0].body.confirmed, undefined, 'confirmed на сервер не уходит')
	await client.close()
})

test('идентификатор создаётся сам, а при сбое 500 запрос повторяется с тем же', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	mock.state.failNextReceiptWith500 = true
	const result = await client.callTool({
		name: 'mison_create_receipt',
		arguments: { point_id: 'p-1', warehouse_id: 412, supplier_id: 87, items: [{ product_id: 5120, quantity: 1, price: 100 }], confirmed: true },
	})
	assert.ok(!result.isError, textOf(result))
	const posted = mock.state.requests.filter((item) => item.path === '/receipts')
	assert.equal(posted.length, 2, 'после 500 был повтор')
	assert.match(posted[0].body.external_id, /^mcp-/)
	assert.equal(posted[0].body.external_id, posted[1].body.external_id, 'повтор с тем же идентификатором')
	await client.close()
})

test('заказ агрегатора: свои цены, доставка, скидка и курьер доходят до API и видны в подтверждении', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const args = {
		point_id: 'p-1',
		order_type_id: 3,
		payment_type_id: 71,
		client: { phone: '998901112233' },
		address: { street: 'Амира Темура 15', latitude: 41.3, longitude: 69.2 },
		items: [{ product_id: 777, quantity: 2, price: 30000, modifiers: [{ product_id: 3884, quantity: 1, price: 3000 }] }],
		delivery_price: 10000,
		discount: 5000,
		courier: { name: 'Бекзод', phone: '998935554433' },
		external_number: '1042',
		source: 'Delever',
	}

	const calc = await client.callTool({ name: 'mison_order_calculate', arguments: { point_id: 'p-1', order_type_id: 3, items: [{ product_id: 777, quantity: 2, price: 30000 }], delivery_price: 10000, discount: 5000 } })
	assert.ok(!calc.isError, textOf(calc))
	assert.match(textOf(calc), /"total_amount":65000/)

	const preview = await client.callTool({ name: 'mison_order_create', arguments: args })
	assert.match(textOf(preview), /по 30\s000 \(цена партнёра\)/)
	assert.match(textOf(preview), /Доставка партнёра: 10\s000/)
	assert.match(textOf(preview), /Скидка партнёра: 5\s000/)
	assert.match(textOf(preview), /Курьер: Бекзод/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/orders').length, 0, 'без confirmed запрос не уходил')

	const created = await client.callTool({ name: 'mison_order_create', arguments: { ...args, confirmed: true } })
	assert.ok(!created.isError, textOf(created))
	const posted = mock.state.requests.filter((item) => item.path === '/orders')[0].body
	assert.equal(posted.items[0].price, 30000)
	assert.equal(posted.items[0].modifiers[0].price, 3000)
	assert.equal(posted.delivery_price, 10000)
	assert.equal(posted.discount, 5000)
	assert.deepEqual(posted.courier, { name: 'Бекзод', phone: '998935554433' })
	assert.equal(posted.external_number, '1042')
	assert.equal(posted.source, 'Delever')
	assert.match(posted.external_id, /^mcp-/)
	await client.close()
})

test('столы и вызов со стола: без confirmed ничего не уходит, 429 — ошибка без повтора', async () => {
	const client = await connect()
	mock.state.requests.length = 0

	const tables = await client.callTool({ name: 'mison_tables', arguments: { point_id: 'p-1' } })
	assert.ok(!tables.isError, textOf(tables))
	assert.match(textOf(tables), /"id":21050/)
	assert.equal(mock.state.requests.find((item) => item.path === '/tables').query.point_id, 'p-1')

	const preview = await client.callTool({ name: 'mison_table_call', arguments: { point_id: 'p-1', table_id: 21050, action_code: 'call_waiter' } })
	assert.match(textOf(preview), /Позвать официанта к столу 21050/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/tables/21050/calls').length, 0, 'без confirmed запрос не уходил')

	const called = await client.callTool({ name: 'mison_table_call', arguments: { point_id: 'p-1', table_id: 21050, action_code: 'request_bill', guest_id: 'tg-1', confirmed: true } })
	assert.ok(!called.isError, textOf(called))
	const posted = mock.state.requests.filter((item) => item.path === '/tables/21050/calls')[0].body
	assert.equal(posted.point_id, 'p-1')
	assert.equal(posted.action_code, 'request_bill')
	assert.equal(posted.guest_id, 'tg-1')
	assert.equal(posted.table_id, undefined, 'table_id уходит в путь, не в тело')

	const again = await client.callTool({ name: 'mison_table_call', arguments: { point_id: 'p-1', table_id: 21051, action_code: 'call_waiter', confirmed: true } })
	assert.equal(again.isError, true)
	assert.match(textOf(again), /\(429\).*уже отправлен/s)
	await client.close()
})

test('409 при отмене приходит как ошибка с текстом сервера и не повторяется', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({ name: 'mison_order_cancel', arguments: { order_id: 778, confirmed: true } })
	assert.equal(result.isError, true)
	assert.match(textOf(result), /\(409\).*только через кассу/s)
	assert.equal(mock.state.requests.filter((item) => item.path === '/orders/778/cancel').length, 1)
	await client.close()
})

test('огромный ответ обрезается с пометкой, итог сохраняется', async () => {
	const client = await connect()
	const result = await client.callTool({ name: 'mison_stock', arguments: {} })
	assert.ok(!result.isError)
	const text = textOf(result)
	assert.ok(text.length <= 60000, `длина ${text.length}`)
	const data = JSON.parse(text)
	assert.equal(data._mcp_truncated.field, 'rows')
	assert.equal(data._mcp_truncated.total, 20000)
	assert.ok(data._mcp_truncated.shown < 20000)
	assert.deepEqual(data.totals, { quantity: 1 })
	await client.close()
})

test('ok(): маленький ответ не трогается', () => {
	assert.equal(ok({ a: 1 }).content[0].text, '{"a":1}')
})

test('без MISON_API_KEY сервер не стартует и объясняет почему', () => {
	const env = { ...process.env }
	delete env.MISON_API_KEY
	const run = spawnSync(process.execPath, [ENTRY], { env, encoding: 'utf8', timeout: 10000 })
	assert.notEqual(run.status, 0)
	assert.match(run.stderr, /MISON_API_KEY/)
})

test('неверная группа в MISON_MCP_GROUPS — понятная ошибка', () => {
	const run = spawnSync(process.execPath, [ENTRY], { env: { ...process.env, MISON_API_KEY: 'x', MISON_MCP_GROUPS: 'reports,foo' }, encoding: 'utf8', timeout: 10000 })
	assert.notEqual(run.status, 0)
	assert.match(run.stderr, /неизвестные группы foo/)
})

test('группа inventories: общие склады и товары есть, поставщиков и прихода нет', async () => {
	const client = await connect({ MISON_MCP_GROUPS: 'inventories' })
	const names = (await client.listTools()).tools.map((tool) => tool.name)
	for (const required of ['mison_points', 'mison_inventory_balances', 'mison_inventory_preview', 'mison_create_inventory', 'mison_get_inventory', 'mison_receipt_warehouses', 'mison_receipt_products']) {
		assert.ok(names.includes(required), `нет ${required}`)
	}
	assert.ok(!names.includes('mison_receipt_suppliers'))
	assert.ok(!names.includes('mison_create_receipt'))
	await client.close()
})

test('приход: is_draft уходит на сервер, итог для подтверждения говорит «черновик»', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const args = { point_id: 'p-1', warehouse_id: 412, supplier_id: 87, items: [{ product_id: 5120, quantity: 2, price: 100 }], is_draft: true }
	const preview = await client.callTool({ name: 'mison_create_receipt', arguments: args })
	assert.match(textOf(preview), /ЧЕРНОВИК/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/receipts').length, 0)

	await client.callTool({ name: 'mison_create_receipt', arguments: { ...args, confirmed: true } })
	assert.equal(mock.state.requests.find((item) => item.path === '/receipts').body.is_draft, true)
	await client.close()
})

test('инвентаризация: без confirmed — итог «черновик», на сервер ничего не уходит', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_create_inventory',
		arguments: { point_id: 'p-1', warehouse_id: 901, items: [{ product_id: 240285, actual_quantity: 20 }] },
	})
	assert.ok(!result.isError)
	assert.match(textOf(result), /НЕ ОТПРАВЛЕНО/)
	assert.match(textOf(result), /ЧЕРНОВИК/)
	assert.match(textOf(result), /external_id=mcp-/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/inventories').length, 0)
	await client.close()
})

test('инвентаризация: по умолчанию уходит черновик (is_draft: true)', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_create_inventory',
		arguments: { point_id: 'p-1', warehouse_id: 901, items: [{ product_id: 240285, actual_quantity: 20 }], external_id: 'INV-1', confirmed: true },
	})
	assert.ok(!result.isError, textOf(result))
	assert.match(textOf(result), /"status":"draft"/)
	const sent = mock.state.requests.find((item) => item.path === '/inventories')
	assert.equal(sent.body.is_draft, true)
	assert.equal(sent.body.confirmed, undefined)
	await client.close()
})

test('инвентаризация: проведение сразу без check отклоняется до запроса', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_create_inventory',
		arguments: { point_id: 'p-1', warehouse_id: 901, items: [{ product_id: 240285, actual_quantity: 20 }], is_draft: false, confirmed: true },
	})
	assert.equal(result.isError, true)
	assert.match(textOf(result), /нужен check/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/inventories').length, 0)
	await client.close()
})

test('инвентаризация: проведение сразу с check уходит; 409 возвращает новые цифры', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const base = { point_id: 'p-1', warehouse_id: 901, items: [{ product_id: 240285, actual_quantity: 20 }], is_draft: false, confirmed: true }

	const posted = await client.callTool({ name: 'mison_create_inventory', arguments: { ...base, check: 'chk-1', external_id: 'INV-2' } })
	assert.ok(!posted.isError, textOf(posted))
	assert.match(textOf(posted), /"status":"posted"/)
	assert.equal(mock.state.requests.find((item) => item.path === '/inventories').body.check, 'chk-1')

	const stale = await client.callTool({ name: 'mison_create_inventory', arguments: { ...base, check: 'stale', external_id: 'INV-3' } })
	assert.equal(stale.isError, true)
	assert.match(textOf(stale), /(409)/)
	assert.match(textOf(stale), /balance_changed/)
	assert.match(textOf(stale), /85500/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/inventories' && item.body.external_id === 'INV-3').length, 1, '409 не повторяется')
	await client.close()
})

test('инвентаризация: расчёт и остатки идут запросами чтения', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const preview = await client.callTool({
		name: 'mison_inventory_preview',
		arguments: { point_id: 'p-1', warehouse_id: 901, items: [{ product_id: 1, actual_quantity: 5 }] },
	})
	assert.match(textOf(preview), /"check":"chk-1"/)
	await client.callTool({ name: 'mison_inventory_balances', arguments: { point_id: 'p-1', warehouse_id: 901, search: 'виш', only_with_balance: true } })
	const balances = mock.state.requests.find((item) => item.path === '/inventories/balances')
	assert.deepEqual(balances.query, { point_id: 'p-1', warehouse_id: '901', search: 'виш', only_with_balance: 'true' })
	await client.close()
})

test('группа transfers: свои инструменты и общие склады с товарами, без прихода и инвентаризации', async () => {
	const client = await connect({ MISON_MCP_GROUPS: 'transfers' })
	const names = (await client.listTools()).tools.map((tool) => tool.name)
	for (const required of ['mison_points', 'mison_transfer_recipients', 'mison_transfer_stock', 'mison_transfer_internal', 'mison_transfer_external', 'mison_get_transfer', 'mison_receipt_warehouses', 'mison_receipt_products']) {
		assert.ok(names.includes(required), `нет ${required}`)
	}
	assert.ok(!names.includes('mison_create_receipt'))
	assert.ok(!names.includes('mison_create_inventory'))
	await client.close()
})

test('перемещение между складами: без confirmed ничего не уходит, с confirmed — уходит с external_id', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const args = { point_id: 'p-1', from_warehouse_id: 926, to_warehouse_id: 927, items: [{ product_id: 246343, quantity: 2 }] }

	const preview = await client.callTool({ name: 'mison_transfer_internal', arguments: args })
	assert.match(textOf(preview), /НЕ ОТПРАВЛЕНО/)
	assert.match(textOf(preview), /ПРОВЕДЕНО СРАЗУ/)
	assert.match(textOf(preview), /external_id=mcp-/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/transfers/internal').length, 0)

	const done = await client.callTool({ name: 'mison_transfer_internal', arguments: { ...args, confirmed: true, external_id: 'TR-1' } })
	assert.ok(!done.isError, textOf(done))
	assert.match(textOf(done), /"status":"posted"/)
	const sent = mock.state.requests.find((item) => item.path === '/transfers/internal')
	assert.equal(sent.body.external_id, 'TR-1')
	assert.equal(sent.body.confirmed, undefined)
	await client.close()
})

test('перемещение между складами: нехватка остатка приходит как 409 с данными и не повторяется', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const result = await client.callTool({
		name: 'mison_transfer_internal',
		arguments: { point_id: 'p-1', from_warehouse_id: 926, to_warehouse_id: 927, items: [{ product_id: 246343, quantity: 500 }], confirmed: true, external_id: 'TR-2' },
	})
	assert.equal(result.isError, true)
	assert.match(textOf(result), /\(409\)/)
	assert.match(textOf(result), /insufficient_stock/)
	assert.equal(mock.state.requests.filter((item) => item.path === '/transfers/internal').length, 1)
	await client.close()
})

test('внешнее перемещение: по умолчанию черновик, отправка — только явным is_draft=false', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const base = { point_id: 'p-1', from_warehouse_id: 926, to_point_id: 'rec-1', to_warehouse_id: 460, items: [{ product_id: 246346, quantity: 1, sale_price: 12000 }] }

	const draftPreview = await client.callTool({ name: 'mison_transfer_external', arguments: base })
	assert.match(textOf(draftPreview), /ЧЕРНОВИК/)

	const draft = await client.callTool({ name: 'mison_transfer_external', arguments: { ...base, confirmed: true, external_id: 'EX-1' } })
	assert.match(textOf(draft), /"status":"draft"/)
	assert.equal(mock.state.requests.find((item) => item.body?.external_id === 'EX-1').body.is_draft, true)

	const sendPreview = await client.callTool({ name: 'mison_transfer_external', arguments: { ...base, is_draft: false } })
	assert.match(textOf(sendPreview), /ОТПРАВЛЕН СРАЗУ/)
	assert.match(textOf(sendPreview), /долг/)

	const sent = await client.callTool({ name: 'mison_transfer_external', arguments: { ...base, is_draft: false, confirmed: true, external_id: 'EX-2' } })
	assert.match(textOf(sent), /"status":"sent"/)
	assert.equal(mock.state.requests.find((item) => item.body?.external_id === 'EX-2').body.is_draft, false)
	await client.close()
})

test('перемещения: справочники и чтение идут запросами чтения', async () => {
	const client = await connect()
	mock.state.requests.length = 0
	const recipients = await client.callTool({ name: 'mison_transfer_recipients', arguments: { point_id: 'p-1' } })
	assert.match(textOf(recipients), /rec-1/)
	// Условия пары доходят до модели: по ним сервер считает цену и долг
	assert.match(textOf(recipients), /settlement_mode/)
	assert.match(textOf(recipients), /price_policy/)
	await client.callTool({ name: 'mison_transfer_stock', arguments: { point_id: 'p-1', warehouse_id: 926, search: 'масл', only_with_balance: true, offset: 50, markup_type: 1 } })
	assert.deepEqual(mock.state.requests.find((item) => item.path === '/transfers/stock').query, { point_id: 'p-1', warehouse_id: '926', search: 'масл', only_with_balance: 'true', offset: '50', markup_type: '1' })
	const transfer = await client.callTool({ name: 'mison_get_transfer', arguments: { external_id: 'EX-2' } })
	assert.deepEqual(mock.state.requests.find((item) => item.path === '/transfers' && item.method === 'GET').query, { external_id: 'EX-2' })
	// Акт расхождений при приёмке доходит до модели как есть
	assert.match(textOf(transfer), /discrepancy/)
	assert.match(textOf(transfer), /sent_quantity/)
	await client.close()
})
