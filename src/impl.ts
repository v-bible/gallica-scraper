import type { LocalContext } from '@/context'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { delay, retry } from 'es-toolkit'
import { PDFDocument } from 'pdf-lib'
import {
  DEFAULT_IGNORE_COMPLETED,
  DEFAULT_OVERWRITE,
  DEFAULT_TO_PDF,
  DELAY_BETWEEN_REQUESTS_MS,
  MAX_RETRY_ATTEMPTS,
  OUTPUT_BASE_DIR,
} from '@/constants'
import { logger } from '@/logger/logger'

type CommandFlags = {
  outDir?: string
  toPdf?: boolean
  ignoreCompleted?: boolean
  overwrite?: boolean
  fromFile?: string
}

type DocumentResult = {
  documentUrl: string
  documentName: string
  errors: string[]
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}

async function fetchWithRetry(url: string): Promise<Response> {
  let status = 0

  return retry(async () => {
    const response = await fetch(url)
    status = response.status
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} (${url})`)
    }
    return response
  }, {
    retries: MAX_RETRY_ATTEMPTS,
    // Exponential backoff, capped at one minute, to ride out rate limits
    delay: attempts => Math.min(DELAY_BETWEEN_REQUESTS_MS * 2 ** attempts, 60_000),
    // Client errors such as 403 or 404 do not change on retry
    shouldRetry: () => status < 400 || status >= 500 || status === 429,
  })
}

export default async function (
  this: LocalContext,
  flags: CommandFlags,
  ...documentUrls: string[]
): Promise<void> {
  const outDirFlag = flags.outDir ?? OUTPUT_BASE_DIR
  const toPdfFlag = flags.toPdf ?? DEFAULT_TO_PDF
  const ignoreCompletedFlag = flags.ignoreCompleted ?? DEFAULT_IGNORE_COMPLETED
  const overwriteFlag = flags.overwrite ?? DEFAULT_OVERWRITE
  const fromFileFlag = flags.fromFile

  let bookUrls = documentUrls

  if (fromFileFlag !== undefined) {
    try {
      const fileContent = await readFile(fromFileFlag, 'utf-8')
      const urlsFromFile = fileContent
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      bookUrls = [
        ...bookUrls,
        ...urlsFromFile,
      ]
    }
    catch (error) {
      logger.error(
        `Error reading from file ${fromFileFlag}: ${getErrorMessage(error)}`,
      )
      throw error
    }
  }

  if (bookUrls.length === 0) {
    logger.error('No document URLs provided.')
    throw new Error('No document URLs provided.')
  }

  if (!existsSync(outDirFlag)) {
    await mkdir(outDirFlag, { recursive: true })
  }

  const currentBooks = await readdir(outDirFlag)

  const processDocument = async (
    documentUrl: string,
  ): Promise<DocumentResult> => {
    const documentNameUrl = documentUrl.replace(
      'https://gallica.bnf.fr/',
      'https://gallica.bnf.fr/services/getSyntheseContent/',
    )

    let documentName = documentUrl.split('/').pop() ?? 'document'
    const errors: string[] = []

    try {
      const existBook = currentBooks.find(book =>
        book.includes(documentName),
      )

      if (existBook !== undefined) {
        documentName = existBook

        logger.info(
          `Document folder ${existBook} already exists in ${outDirFlag}, using existing name.`,
        )
      }
      else {
        const response = await fetchWithRetry(documentNameUrl)
        // eslint-disable-next-line ts/no-unsafe-assignment
        const data = await response.json() as any
        // eslint-disable-next-line ts/no-unsafe-call, ts/no-unsafe-member-access
        documentName = `[${documentName}]_(${data.fragment.parameters.gallicarte.title.replaceAll('/', '_').replaceAll(' | Gallica', '')})`

        logger.info(`Fetched document name: ${documentName}`)
      }
    }
    catch (error) {
      errors.push(`document-name: ${getErrorMessage(error)}`)
      logger.warn(
        `Could not fetch document name from ${documentNameUrl}, using default name: ${documentName}`,
      )
      return {
        documentUrl,
        documentName,
        errors,
      }
    }

    const documentOutputPath = `${outDirFlag}/${documentName}`
    const pdfPath = `${documentOutputPath}/${documentName}.pdf`

    await mkdir(documentOutputPath, { recursive: true })

    // Skip if PDF already exists
    if (ignoreCompletedFlag && !overwriteFlag && toPdfFlag && existsSync(pdfPath)) {
      logger.info(`PDF already exists at ${pdfPath}, skipping document.`)
      return {
        documentUrl,
        documentName,
        errors,
      }
    }

    let images: { url: string, name: string }[] = []
    try {
      let manifest = null

      if (existsSync(`${documentOutputPath}/manifest.json`)) {
        const manifestContent = await readFile(
          `${documentOutputPath}/manifest.json`,
          'utf-8',
        )
        // eslint-disable-next-line ts/no-unsafe-assignment
        manifest = JSON.parse(manifestContent)
        logger.info(
          `Loaded existing manifest from ${documentOutputPath}/manifest.json`,
        )
      }
      else {
        const manifestUrl = documentUrl.replace(
          'https://gallica.bnf.fr/',
          'https://gallica.bnf.fr/services/ajax/pagination/SINGLE/',
        )

        manifest = await (await fetchWithRetry(manifestUrl)).json()

        logger.info(`Fetched manifest from ${manifestUrl}`)

        await writeFile(
          `${documentOutputPath}/manifest.json`,
          JSON.stringify(manifest, null, 2),
          'utf-8',
        )
      }

      // eslint-disable-next-line ts/no-unsafe-assignment, ts/no-unsafe-call, ts/no-unsafe-member-access
      images = (manifest?.fragment?.contenu ?? []).map(
        (item: any, idx: number) => {
          // eslint-disable-next-line ts/no-unsafe-assignment
          const { url } = item
          // eslint-disable-next-line ts/no-unsafe-assignment, ts/no-unsafe-call
          const downloadUrl = url
            // eslint-disable-next-line ts/no-unsafe-member-access
            .replace(
              'https://gallica.bnf.fr/services/ajax/pagination/page/SINGLE/',
              'https://gallica.bnf.fr/',
            )
            // eslint-disable-next-line ts/no-unsafe-member-access
            .replace('.image', '.highres')
          // eslint-disable-next-line ts/no-unsafe-member-access
          const name = `[${idx + 1}]_${item.contenu}.jpeg`

          // eslint-disable-next-line ts/no-unsafe-assignment
          return { url: downloadUrl, name }
        },
      )
    }
    catch (error) {
      errors.push(`manifest: ${getErrorMessage(error)}`)

      return {
        documentUrl,
        documentName,
        errors,
      }
    }

    const currentFiles = await readdir(documentOutputPath)

    for (const [index, imageData] of images.entries()) {
      const fileExists = currentFiles.includes(imageData.name)
      if (fileExists && !overwriteFlag) {
        logger.info(
          `File ${imageData.name} already exists in ${documentOutputPath}, skipping download.`,
        )

        continue
      }

      logger.info(
        `Downloading image ${index + 1}/${images.length}: ${imageData.url}`,
      )

      try {
        const filename = imageData.name
        const filePath = `${documentOutputPath}/${filename}`

        const response = await fetchWithRetry(imageData.url)
        const buffer = Buffer.from(await response.arrayBuffer())

        // Rename after writing so an interrupted run leaves no truncated image
        await writeFile(`${filePath}.part`, buffer)
        await rename(`${filePath}.part`, filePath)
        logger.info(`Saved image to ${filePath}`)

        await delay(DELAY_BETWEEN_REQUESTS_MS)
      }
      catch (error) {
        errors.push(`image: ${getErrorMessage(error)}`)
        logger.error(
          // eslint-disable-next-line ts/restrict-template-expressions
          `Error downloading or saving image url ${imageData.url}: ${error}`,
        )

        return {
          documentUrl,
          documentName,
          errors,
        }
      }
    }

    if (toPdfFlag) {
      logger.info('Converting images to PDF...')

      try {
        const pdfDoc = await PDFDocument.create()

        for (const [index, imageData] of images.entries()) {
          logger.info(`Adding image ${index + 1}/${images.length} to PDF`)

          const imageFilePath = `${documentOutputPath}/${imageData.name}`
          const imageBytes = await readFile(imageFilePath)

          let image
          if (imageData.name.toLowerCase().endsWith('.png')) {
            image = await pdfDoc.embedPng(imageBytes)
          }
          else {
            image = await pdfDoc.embedJpg(imageBytes)
          }

          const page = pdfDoc.addPage([image.width, image.height])
          page.drawImage(image, {
            x: 0,
            y: 0,
            width: image.width,
            height: image.height,
          })
        }

        const pdfBytes = await pdfDoc.save()
        const pdfPath = `${documentOutputPath}/${documentName}.pdf`
        await writeFile(pdfPath, pdfBytes)
        logger.info(`PDF saved to ${pdfPath}`)
      }
      catch (error) {
        errors.push(`pdf: ${getErrorMessage(error)}`)

        // eslint-disable-next-line ts/restrict-template-expressions
        logger.error(`Error saving PDF to ${pdfPath}: ${error}`)

        return {
          documentUrl,
          documentName,
          errors,
        }
      }
    }

    return {
      documentUrl,
      documentName,
      errors,
    }
  }

  const results: DocumentResult[] = []
  for (const documentUrl of bookUrls) {
    const result = await processDocument(documentUrl)
    results.push(result)
  }

  const failedDocuments = results.filter(result => result.errors.length > 0)

  const reportPath = `${outDirFlag}/crawl-report.json`
  await mkdir(outDirFlag, { recursive: true })
  await writeFile(
    reportPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalDocuments: results.length,
        failedDocuments: failedDocuments.length,
        documents: results,
      },
      null,
      2,
    ),
    'utf-8',
  )
  logger.info(`Crawl report saved to ${reportPath}`)

  if (failedDocuments.length > 0) {
    for (const failed of failedDocuments) {
      logger.error(
        `Failed ${failed.documentUrl}: ${failed.errors.join(' | ')}`,
      )
    }

    throw new Error(
      `Failed to process ${failedDocuments.length}/${bookUrls.length} documents`,
    )
  }
}
