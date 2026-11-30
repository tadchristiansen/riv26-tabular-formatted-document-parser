import boto3 
import botocore 
from pypdf import PdfReader, PdfWriter
import pdf2image 
import json
import urllib.parse
import logging 
import os 

logger = logging.getLogger()
logger.setLevel(logging.INFO)

DYNAMOTABLE= os.getenv('DYNAMO_TABLE_NAME')

SUPPORTED_FILE_TYPES = ('pdf', 'jpeg', 'jpg', 'png')
# Stop calling Textract when less than this much run time is left, so the
# status can still be written before Lambda kills the invocation.
MIN_REMAINING_MS = 20000


class UserInputError(Exception):
    """A permanent, user-caused failure. The message is safe to show to the user."""


def get_pages(pdf_path, pages, output_path):
    logger.info(f'Getting Pages {pages}')
    pdf_reader = PdfReader(pdf_path)
    pdf_writer = PdfWriter()
    total_pages = len(pdf_reader.pages)
    if not pages or pages[0] == '': 
        # if user has not specified page numbers, extract from all pages
        for page in range(total_pages):
            write_page(pdf_reader, pdf_writer, page)
    else: 
        # otherwise process the page numbers 
        try:
            for page in pages: 
                if (page.find("-") != -1):
                    # format of page_start - page_end
                    pgs = page.split('-')
                    start, end = int(pgs[0]), int(pgs[1])
                else:
                    start = end = int(page)
                if start < 1 or end < start or end > total_pages:
                    raise UserInputError('Page out of range')
                for pg in range(start, end + 1):
                    write_page(pdf_reader, pdf_writer, pg - 1)
        except ValueError:
            raise UserInputError('Invalid page selection')
    with open(output_path, 'wb') as out: 
        pdf_writer.write(out)

def write_page(reader, writer, page):
    pg = reader.pages[page]
    writer.add_page(pg)
    logger.info(f'Appending Page#{page}')

def convert_to_imgs(pdf_path):
    logger.info("Converting PDF to Images")
    with open(pdf_path, 'rb') as f: 
        content = f.read()
    logger.info(f'PDF size is {len(content)} bytes')
    folder_path = '/tmp/'
    file_names = pdf2image.convert_from_bytes(content, dpi=500, output_folder=folder_path, fmt='JPEG', paths_only=True)
    logger.info(f'Images are {file_names}')
    return file_names 

def textract_img(path_arr, remaining_ms=None):
    textract = boto3.client('textract')
    result = []
    for path in path_arr: 
        if remaining_ms is not None and remaining_ms() < MIN_REMAINING_MS:
            raise TimeoutError('Processing timed out')
        logger.info(f'Reading File in Path {path}')
        with open(path, "rb") as img_file:
            data = img_file.read()
        response = textract.analyze_document(
            Document={
                'Bytes': data
            },
            FeatureTypes=["TABLES"]
        )
        result.append(response)
    logger.info("Finished Textract")
    return result 

def insert_into_s3(obj, bucket, objname): 
    s3_client = boto3.client('s3')
    s3_client.put_object(Body=obj, Bucket=bucket, Key=objname)
    logger.info(f'Inserted {objname} to S3 bucket {bucket}')

def get_s3_object(bucket, key, filename):
    s3_client = boto3.client('s3')
    try:    
        with open(filename, 'wb') as f:
            s3_client.download_fileobj(bucket, key, f)
    except botocore.exceptions.ClientError as e: 
        raise e 

def get_json_s3(bucket, key):
    s3 = boto3.resource('s3')
    content_object = s3.Object(bucket, key)
    file_content = content_object.get()['Body'].read().decode('utf-8')
    return json.loads(file_content)

def get_rows_columns_map(table_result, blocks_map, confidence):
    rows = {}
    for relationship in table_result['Relationships']:
        if relationship['Type'] == 'CHILD':
            for child_id in relationship['Ids']:
                cell = blocks_map[child_id]
                if cell['BlockType'] == 'CELL':
                    row_index = cell['RowIndex']
                    col_index = cell['ColumnIndex']
                    if row_index not in rows:
                        # create new row
                        rows[row_index] = {}
                        
                    # get the text value
                    rows[row_index][col_index] = get_text(cell, blocks_map, confidence)
    return rows


def get_text(result, blocks_map, confidence):
    """
    Add confidence + remove comma 
    """
    text = ''
    if 'Relationships' in result:
        for relationship in result['Relationships']:
            if relationship['Type'] == 'CHILD':
                for child_id in relationship['Ids']:
                    word = blocks_map[child_id]
                    if word['BlockType'] == 'WORD' and word['Confidence'] >= confidence:
                        text += word['Text'] + ' '
                    if word['BlockType'] == 'SELECTION_ELEMENT':
                        if word['SelectionStatus'] =='SELECTED':
                            text +=  'X '    
    return text

def get_table_csv_results(response, confidence):
    # Get the text blocks
    blocks = []
    for page in response: 
        blocks.append(page['Blocks'])
    blocks_map = {}
    table_blocks = []

    for block_list in blocks:
        # print(type(block_list))
        print(f'block list length is {len(block_list)}')
        for block in block_list:
            # print(type(block))
            # print(f'Block is {block}')
            blocks_map[block['Id']] = block
            if block['BlockType'] == "TABLE":
                table_blocks.append(block)

    if len(table_blocks) <= 0:
        return "<b> NO TABLE FOUND </b>"

    csv = ''
    for index, table in enumerate(table_blocks):
        csv += generate_table_csv(table, blocks_map, index, confidence)
        csv += '\n\n'

    return csv

def generate_table_csv(table_result, blocks_map, table_index, confidence):
    rows = get_rows_columns_map(table_result, blocks_map, confidence)

    table_id = 'Table_' + str(table_index)
    
    # get cells.
    csv = 'Table: {0}\n\n'.format(table_id)

    for row_index, cols in rows.items():
        
        for col_index, text in cols.items():
            csv += '{}'.format(text) + ";"
        csv += '\n'
        
    csv += '\n\n\n'
    return csv

def find_nth(haystack, needle, n):
    # https://stackoverflow.com/questions/1883980/find-the-nth-occurrence-of-substring-in-a-string
    start = haystack.find(needle)
    while start >= 0 and n > 1:
        start = haystack.find(needle, start+len(needle))
        n -= 1
    return start

def set_status(key, status, error_message=None):
    """Write the processing status for a file. Never raises, so a failed
    status write cannot hide the original error or trigger an async retry."""
    if not key:
        logger.error('Cannot write status: no file key available')
        return
    try:
        table = boto3.resource('dynamodb').Table(DYNAMOTABLE)
        if error_message is None:
            table.update_item(
                Key={'id': key},
                UpdateExpression='set #status = :status',
                ConditionExpression='attribute_exists(id)',
                ExpressionAttributeNames={'#status': 'status'},
                ExpressionAttributeValues={':status': status}
            )
        else:
            table.update_item(
                Key={'id': key},
                UpdateExpression='set #status = :status, #err = :err',
                ConditionExpression='attribute_exists(id)',
                ExpressionAttributeNames={'#status': 'status', '#err': 'errorMessage'},
                ExpressionAttributeValues={':status': status, ':err': error_message}
            )
    except Exception:
        logger.exception(f'Failed to write status "{status}" for {key}')

def validate_job(json_content):
    """Check the job description uploaded by the UI. Returns file_type in lower case."""
    for field in ('key', 'keyName', 'file_type', 'confidence'):
        if field not in json_content:
            raise UserInputError('Invalid processing request')
    for field in ('key', 'keyName'):
        value = json_content[field]
        if not isinstance(value, str) or not value or '/' in value or '\\' in value or '..' in value:
            raise UserInputError('Invalid processing request')
    file_type = str(json_content['file_type']).lower()
    if file_type not in SUPPORTED_FILE_TYPES:
        raise UserInputError('Unsupported file type')
    try:
        int(json_content['confidence'])
    except (TypeError, ValueError):
        raise UserInputError('Invalid confidence value')
    return file_type

def handler(event, context):
    key = None
    temp_files = []
    try:
        # get the bucket info 
        bucket = event['Records'][0]['s3']['bucket']['name']
        #get the file/key name
        json_key = urllib.parse.unquote_plus(event['Records'][0]['s3']['object']['key'], encoding='utf-8')
        logger.info(f'Bucket is {bucket}')
        logger.info(f'Key for JSON is {json_key}')
        # Get the amplify user from the prefix 
        amplify_user = json_key[find_nth(json_key,"/",1)+1:find_nth(json_key,"/",2)]
        json_content = get_json_s3(bucket, json_key)
        # Get contents of JSON 
        key = json_content.get("key") if isinstance(json_content, dict) else None
        logger.info(f'Key for file is {key}')
        if not isinstance(json_content, dict):
            raise UserInputError('Invalid processing request')
        file_type = validate_job(json_content)
        output_path = '/tmp/s3_' + key
        file_path = '/tmp/' + key
        temp_files.extend([file_path, output_path])
        # Get and download the s3 object 
        get_s3_object(bucket, "protected/"+amplify_user+"/"+key, file_path)
        # Check if file is PDF or Image type (JPEG, JPG, or PNG)
        if file_type == 'pdf':
            # Get the pages specified into a new file object 
            get_pages(file_path, json_content.get("pages", []), output_path)
            # Convert the PDF to images 
            img_arr = convert_to_imgs(output_path)
            temp_files.extend(img_arr)
        else:
            img_arr = [file_path]
        response = textract_img(img_arr, context.get_remaining_time_in_millis)
        table_csv = get_table_csv_results(response, int(json_content["confidence"]))
        output_key = 'protected/'+ amplify_user + '/csv/' + json_content["keyName"] + '.csv'
        insert_into_s3(table_csv, bucket, output_key)
        set_status(key, 'Success')
        return {'result' : "Success", 'Output' : output_key} 
    except UserInputError as e:
        logger.warning(f'Rejected request for {key}: {e}')
        set_status(key, 'Error', str(e))
        return {'result': 'Error'}
    except TimeoutError as e:
        logger.error(f'Timed out processing {key}')
        set_status(key, 'Error', str(e))
        return {'result': 'Error'}
    except (botocore.exceptions.ClientError, botocore.exceptions.ParamValidationError) as e:
        code = e.response.get('Error', {}).get('Code') if isinstance(e, botocore.exceptions.ClientError) else 'ParamValidationError'
        logger.exception(f'AWS error ({code}) processing {key}')
        if code in ('BadDocumentException', 'UnsupportedDocumentException', 'InvalidParameterException', 'DocumentTooLargeException'):
            message = 'The document could not be read. It may be too large, corrupt or an unsupported format'
        elif code in ('NoSuchKey', '404'):
            message = 'Uploaded file not found'
        else:
            message = 'AWS Botocore Error'
        set_status(key, 'Error', message)
        return {'result': 'Error'}
    except Exception:
        logger.exception(f'Unexpected error processing {key}')
        set_status(key, 'Error', 'Could not convert data')
        return {'result': 'Error'}
    finally:
        for path in temp_files:
            try:
                os.remove(path)
            except OSError:
                pass
